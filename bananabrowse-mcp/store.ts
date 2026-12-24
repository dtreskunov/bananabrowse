import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  SESSION_RETENTION_MS,
  UNPAIRED_BROWSER_MS,
  PAIRED_BROWSER_MS,
  validName,
  type Wire,
} from '../shared/protocol.js';
import { requireValue } from './errors.js';
import type { Agent } from './config.js';

export const SCHEMA_VERSION = 6;
export const REFRESH_GRACE_MS = 300_000;
export const token = () => randomBytes(32).toString('base64url');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const matchesSessionToken = (value: unknown, digest: string | undefined) =>
  typeof value === 'string' &&
  digest !== undefined &&
  timingSafeEqual(Buffer.from(hash(value), 'hex'), Buffer.from(digest, 'hex'));
export const cleanText = (value: unknown, max: number) =>
  String(value ?? '')
    // eslint-disable-next-line no-control-regex -- strips control characters on purpose
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, max);

export interface BrowserRow {
  id: string;
  name: string;
  key_id: string;
  public_key: string;
  extension_origin: string;
  created_at: number;
  last_seen: number;
  refresh_hash: string;
  previous_refresh_hash: string | null;
  rotated_at: number;
}
export interface BrowserSummary {
  id: string;
  name: string;
  created_at: number;
  last_seen: number;
  pairings: number;
}
export interface AgentBrowser {
  id: string;
  name: string;
  last_seen: number;
  paired_at: number;
}
export interface PairingRow {
  agent_id: string;
  browser_id: string;
  created_at: number;
}
export interface SessionRow {
  id: string;
  agent_id: string;
  browser_id: string;
  group_id: string;
  group_client_id: string;
  purpose: string;
  title: string;
  created_at: number;
  expires_at: number;
}
export interface TabRow {
  id: string;
  session_id: string;
  url: string;
  title: string;
}
export interface SessionRequestRow {
  agent_id: string;
  browser_id: string;
  request_hash: string;
  fingerprint: string;
  session_id: string | null;
  access_hash: string;
  expires_at: number;
}

export function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE browsers (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL, extension_origin TEXT NOT NULL, created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL, refresh_hash TEXT NOT NULL UNIQUE, previous_refresh_hash TEXT,
      rotated_at INTEGER NOT NULL);
    CREATE TABLE pairings (agent_id TEXT NOT NULL,
      browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL, PRIMARY KEY(agent_id, browser_id));
    CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, browser_id TEXT NOT NULL,
      group_id TEXT NOT NULL UNIQUE, group_client_id TEXT NOT NULL, purpose TEXT NOT NULL,
      title TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      UNIQUE(browser_id, group_client_id),
      FOREIGN KEY(agent_id, browser_id) REFERENCES pairings(agent_id, browser_id) ON DELETE CASCADE);
    CREATE TABLE tabs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      url TEXT NOT NULL, title TEXT NOT NULL);
    PRAGMA user_version=6;
  `);
}

/** OAuth agents show the origin hosting their client metadata document as their verified website. */
function oauthIdentity(id: string, clientId: string, name: string): Agent {
  return { id, name, url: new URL(clientId).origin };
}

export class Store {
  now: () => number;
  db: DatabaseSync;
  private readonly sessionTokenKey: string;
  constructor(path: string, options: { now?: () => number } = {}) {
    this.now = options.now || Date.now;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    try {
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version;
      const tables = this.db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all();
      if (!tables.length && version === 0) initializeSchema(this.db);
      // Clean break: older layouts are never upgraded in place.
      else requireValue(version === SCHEMA_VERSION, 'SCHEMA_VERSION_UNSUPPORTED');
      // Dynamic client registration was removed: drop its clients with their identities and pairings.
      if (this.db.prepare("SELECT 1 FROM pragma_table_info('oauth_clients') WHERE name='secret_hash'").get())
        this.transaction(() => {
          this.db.exec(`DELETE FROM pairings WHERE agent_id IN (SELECT id FROM oauth_agents);
            DELETE FROM oauth_agents; DROP TABLE oauth_clients;`);
        });
      // Codes now name the approving browser, which is paired only on redemption. Codes live two minutes.
      if (
        this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='oauth_codes'").get() &&
        !this.db.prepare("SELECT 1 FROM pragma_table_info('oauth_codes') WHERE name='browser_id'").get()
      )
        this.db.exec('DROP TABLE oauth_codes');
      // Additive OAuth tables preserve existing v6 browsers, pairings and sessions.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS session_requests (
          agent_id TEXT NOT NULL, browser_id TEXT NOT NULL, request_hash TEXT NOT NULL,
          fingerprint TEXT NOT NULL, session_id TEXT UNIQUE REFERENCES sessions(id) ON DELETE SET NULL,
          access_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
          PRIMARY KEY(agent_id, request_hash),
          FOREIGN KEY(agent_id, browser_id) REFERENCES pairings(agent_id, browser_id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS oauth_clients (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, fetched_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS oauth_agents (
          id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS oauth_grants (
          id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES oauth_agents(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS oauth_codes (
          hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES oauth_agents(id) ON DELETE CASCADE,
          browser_id TEXT NOT NULL REFERENCES browsers(id) ON DELETE CASCADE, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
          expires_at INTEGER NOT NULL, grant_id TEXT REFERENCES oauth_grants(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS oauth_tokens (
          hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS oauth_agents_client ON oauth_agents(client_id);
        CREATE INDEX IF NOT EXISTS oauth_grants_agent ON oauth_grants(agent_id);
        CREATE INDEX IF NOT EXISTS oauth_codes_agent ON oauth_codes(agent_id);
        CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens(grant_id);
        CREATE TRIGGER IF NOT EXISTS oauth_unpaired AFTER DELETE ON pairings
          WHEN NOT EXISTS (SELECT 1 FROM pairings WHERE agent_id=OLD.agent_id)
          BEGIN
            DELETE FROM oauth_codes WHERE agent_id=OLD.agent_id;
            DELETE FROM oauth_grants WHERE agent_id=OLD.agent_id;
            DELETE FROM oauth_agents WHERE id=OLD.agent_id;
          END;
      `);
      // A persisted server key makes recovery deterministic without storing plaintext task credentials.
      this.db.prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES('session-token-key',?)").run(token());
      this.sessionTokenKey = String(
        this.db.prepare("SELECT value FROM metadata WHERE key='session-token-key'").get()!.value,
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = run();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  nextId(prefix: string): string {
    const key = `seq:${prefix}`;
    const current = Number(this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value || 0) + 1;
    this.db
      .prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, String(current));
    return `${prefix}${current.toString(36)}`;
  }

  registerBrowser({
    name,
    key_id,
    public_key,
    extension_origin,
  }: {
    name: unknown;
    key_id: string;
    public_key: Wire;
    extension_origin: string;
  }): { id: string; refresh_token: string } {
    requireValue(validName(name), 'INVALID_ARGUMENTS');
    return this.transaction(() => {
      requireValue(
        !this.db.prepare('SELECT 1 FROM browsers WHERE key_id=?').get(key_id),
        'KEY_ALREADY_REGISTERED',
        409,
      );
      requireValue(
        (this.db.prepare('SELECT count(*) AS n FROM browsers').get()!.n as number) < 10_000,
        'RATE_LIMITED',
        429,
      );
      const id = this.nextId('b'),
        refresh = token(),
        now = this.now();
      this.db
        .prepare(
          `INSERT INTO browsers(id,name,key_id,public_key,extension_origin,created_at,last_seen,refresh_hash,rotated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(id, name.trim(), key_id, JSON.stringify(public_key), extension_origin, now, now, hash(refresh), now);
      return { id, refresh_token: refresh };
    });
  }
  browser(id: string): BrowserRow | undefined {
    return this.db.prepare('SELECT * FROM browsers WHERE id=?').get(id) as BrowserRow | undefined;
  }
  listBrowsers(): BrowserSummary[] {
    return this.db
      .prepare(
        `SELECT b.id,b.name,b.created_at,b.last_seen,
      (SELECT count(*) FROM pairings p WHERE p.browser_id=b.id) AS pairings FROM browsers b ORDER BY b.created_at`,
      )
      .all() as unknown as BrowserSummary[];
  }
  /** Rotates the refresh token. Reuse of a superseded token outside a short grace window revokes the browser. */
  rotateRefresh(browserId: string, presented: unknown): string {
    const next = this.transaction(() => {
      const row = this.browser(browserId);
      if (!row || typeof presented !== 'string' || presented.length > 128) return null;
      const digest = hash(presented);
      if (digest !== row.refresh_hash) {
        const withinGrace = this.now() - row.rotated_at <= REFRESH_GRACE_MS;
        if (digest !== row.previous_refresh_hash) return null;
        if (!withinGrace) {
          this.db.prepare('DELETE FROM browsers WHERE id=?').run(browserId);
          return null;
        }
      }
      const value = token();
      this.db
        .prepare(
          `UPDATE browsers SET previous_refresh_hash=refresh_hash, refresh_hash=?, rotated_at=?, last_seen=?
        WHERE id=?`,
        )
        .run(hash(value), this.now(), this.now(), browserId);
      return value;
    });
    requireValue(next, 'NOT_AUTHORIZED', 401);
    return next;
  }
  renameBrowser(id: string, name: unknown): void {
    requireValue(validName(name), 'INVALID_ARGUMENTS');
    requireValue(
      this.db.prepare('UPDATE browsers SET name=? WHERE id=?').run(name.trim(), id).changes === 1,
      'NOT_FOUND',
      404,
    );
  }
  touchBrowser(id: string): void {
    this.db.prepare('UPDATE browsers SET last_seen=? WHERE id=?').run(this.now(), id);
  }
  deleteBrowser(id: string): boolean {
    return this.db.prepare('DELETE FROM browsers WHERE id=?').run(id).changes === 1;
  }

  /** Pairs and returns the browser's name, suffixed " (n)" if another of the agent's browsers already uses it. */
  pair(agentId: string, browserId: string): string {
    return this.transaction(() => {
      this.db
        .prepare('INSERT OR IGNORE INTO pairings(agent_id,browser_id,created_at) VALUES(?,?,?)')
        .run(agentId, browserId, this.now());
      const { name } = this.browser(browserId)!;
      const taken = new Set(
        this.db
          .prepare(
            `SELECT b.name FROM pairings p JOIN browsers b ON b.id=p.browser_id
        WHERE p.agent_id=? AND b.id<>?`,
          )
          .all(agentId, browserId)
          .map((row) => row.name),
      );
      if (!taken.has(name)) return name;
      const base = name.replace(/ \(\d+\)$/, '');
      let n = 2,
        unique: string;
      do {
        const suffix = ` (${n++})`;
        unique = `${base.slice(0, 80 - suffix.length)}${suffix}`;
      } while (taken.has(unique));
      this.db.prepare('UPDATE browsers SET name=? WHERE id=?').run(unique, browserId);
      return unique;
    });
  }
  unpair(agentId: string, browserId: string): boolean {
    return (
      this.db.prepare('DELETE FROM pairings WHERE agent_id=? AND browser_id=?').run(agentId, browserId).changes === 1
    );
  }
  paired(agentId: string, browserId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM pairings WHERE agent_id=? AND browser_id=?').get(agentId, browserId));
  }
  browsersForAgent(agentId: string): AgentBrowser[] {
    return this.db
      .prepare(
        `SELECT b.id,b.name,b.last_seen,p.created_at AS paired_at FROM pairings p
      JOIN browsers b ON b.id=p.browser_id WHERE p.agent_id=? ORDER BY p.created_at`,
      )
      .all(agentId) as unknown as AgentBrowser[];
  }
  agentsForBrowser(browserId: string): { agent_id: string; created_at: number }[] {
    return this.db
      .prepare('SELECT agent_id,created_at FROM pairings WHERE browser_id=? ORDER BY created_at')
      .all(browserId) as unknown as { agent_id: string; created_at: number }[];
  }
  listPairings(): PairingRow[] {
    return this.db
      .prepare('SELECT agent_id,browser_id,created_at FROM pairings ORDER BY created_at')
      .all() as unknown as PairingRow[];
  }
  pruneAgents(knownIds: Iterable<string>): void {
    const known = new Set(knownIds);
    for (const { agent_id } of this.db.prepare('SELECT DISTINCT agent_id FROM pairings').all() as {
      agent_id: string;
    }[]) {
      if (!known.has(agent_id)) this.db.prepare('DELETE FROM pairings WHERE agent_id=?').run(agent_id);
    }
  }
  oauthAgents(): Agent[] {
    const rows = this.db
      .prepare('SELECT a.id,c.id AS client_id,c.name FROM oauth_agents a JOIN oauth_clients c ON c.id=a.client_id')
      .all() as { id: string; client_id: string; name: string }[];
    return rows.map((row) => oauthIdentity(row.id, row.client_id, row.name));
  }
  oauthAgent(clientId: string, browserId: string): Agent {
    const existing = this.db
      .prepare(
        `SELECT a.id FROM oauth_agents a JOIN pairings p ON p.agent_id=a.id
           WHERE a.client_id=? AND p.browser_id=? ORDER BY p.created_at,a.id LIMIT 1`,
      )
      .get(clientId, browserId);
    const client = this.db.prepare('SELECT name FROM oauth_clients WHERE id=?').get(clientId);
    requireValue(client, 'NOT_AUTHORIZED', 401);
    const id = existing ? String(existing.id) : `oauth-${randomBytes(12).toString('hex')}`;
    if (!existing) {
      requireValue(
        Number(this.db.prepare('SELECT count(*) AS n FROM oauth_agents').get()!.n) < 10_000,
        'RATE_LIMITED',
        429,
      );
      this.db.prepare('INSERT INTO oauth_agents(id,client_id) VALUES(?,?)').run(id, clientId);
    }
    return oauthIdentity(id, clientId, String(client.name));
  }

  createSession({
    agent_id,
    browser_id,
    group_client_id,
    purpose,
    title,
    request_key,
    fingerprint,
  }: {
    agent_id: string;
    browser_id: string;
    group_client_id: string;
    purpose: string;
    title: unknown;
    request_key: string;
    fingerprint: string;
  }): SessionRow {
    return this.transaction(() => {
      requireValue(this.paired(agent_id, browser_id), 'NOT_FOUND', 404);
      requireValue(
        !this.db
          .prepare('SELECT 1 FROM sessions WHERE browser_id=? AND group_client_id=?')
          .get(browser_id, group_client_id),
        'INVALID_MESSAGE',
      );
      const id = this.nextId('s'),
        group = this.nextId('g'),
        now = this.now();
      this.db
        .prepare(
          `INSERT INTO sessions(id,agent_id,browser_id,group_id,group_client_id,purpose,title,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          agent_id,
          browser_id,
          group,
          group_client_id,
          purpose,
          cleanText(title, 120),
          now,
          now + SESSION_RETENTION_MS,
        );
      this.db
        .prepare(
          `INSERT INTO session_requests(agent_id,browser_id,request_hash,fingerprint,session_id,access_hash,expires_at)
           VALUES(?,?,?,?,?,?,?)`,
        )
        .run(
          agent_id,
          browser_id,
          hash(request_key),
          fingerprint,
          id,
          hash(this.sessionToken(agent_id, request_key)),
          now + SESSION_RETENTION_MS,
        );
      return this.session(id)!;
    });
  }
  sessionToken(agentId: string, requestKey: string): string {
    return createHmac('sha256', this.sessionTokenKey)
      .update(JSON.stringify([agentId, requestKey]))
      .digest('base64url');
  }
  sessionRequest(agentId: string, requestKey: string): SessionRequestRow | undefined {
    return this.db
      .prepare('SELECT * FROM session_requests WHERE agent_id=? AND request_hash=?')
      .get(agentId, hash(requestKey)) as SessionRequestRow | undefined;
  }
  sessionAccessHash(sessionId: string): string | undefined {
    return this.db.prepare('SELECT access_hash FROM session_requests WHERE session_id=?').get(sessionId)
      ?.access_hash as string | undefined;
  }
  session(id: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as SessionRow | undefined;
  }
  sessionsForBrowser(browserId: string): SessionRow[] {
    return this.db
      .prepare('SELECT * FROM sessions WHERE browser_id=? ORDER BY created_at')
      .all(browserId) as unknown as SessionRow[];
  }
  sessionsForAgent(agentId: string): SessionRow[] {
    return this.db
      .prepare('SELECT * FROM sessions WHERE agent_id=? ORDER BY created_at')
      .all(agentId) as unknown as SessionRow[];
  }
  listSessions(): SessionRow[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY created_at').all() as unknown as SessionRow[];
  }
  keepSession(id: string, title: unknown): void {
    this.db
      .prepare('UPDATE sessions SET title=?, expires_at=? WHERE id=?')
      .run(cleanText(title, 120), this.now() + SESSION_RETENTION_MS, id);
  }
  deleteSession(id: string): boolean {
    return this.transaction(() => {
      this.db
        .prepare('UPDATE session_requests SET expires_at=? WHERE session_id=?')
        .run(this.now() + SESSION_RETENTION_MS, id);
      return this.db.prepare('DELETE FROM sessions WHERE id=?').run(id).changes === 1;
    });
  }

  tabsForSession(sessionId: string): TabRow[] {
    return this.db
      .prepare('SELECT * FROM tabs WHERE session_id=? ORDER BY rowid')
      .all(sessionId) as unknown as TabRow[];
  }
  tab(id: string): TabRow | undefined {
    return this.db.prepare('SELECT * FROM tabs WHERE id=?').get(id) as TabRow | undefined;
  }
  createTab(sessionId: string, url: unknown, title: unknown): string {
    return this.transaction(() => {
      const id = this.nextId('t');
      this.db
        .prepare('INSERT INTO tabs(id,session_id,url,title) VALUES(?,?,?,?)')
        .run(id, sessionId, cleanText(url, 2048), cleanText(title, 160));
      return id;
    });
  }
  updateTab(id: string, url: unknown, title: unknown): void {
    this.db.prepare('UPDATE tabs SET url=?, title=? WHERE id=?').run(cleanText(url, 2048), cleanText(title, 160), id);
  }
  deleteTab(id: string): void {
    this.db.prepare('DELETE FROM tabs WHERE id=?').run(id);
  }

  sweep(): { sessions: string[]; browsers: string[] } {
    const now = this.now();
    const expired = this.db
      .prepare('SELECT id FROM sessions WHERE expires_at<=?')
      .all(now)
      .map((row) => row.id as string);
    for (const id of expired) this.deleteSession(id);
    this.db.prepare('DELETE FROM session_requests WHERE session_id IS NULL AND expires_at<=?').run(now);
    // Pairings and sessions cascade. Online browsers are touched every heartbeat, so only offline ones age out.
    const stale = this.db
      .prepare(
        `SELECT id FROM browsers WHERE last_seen<=? OR (last_seen<=? AND NOT EXISTS
      (SELECT 1 FROM pairings p WHERE p.browser_id=browsers.id))`,
      )
      .all(now - PAIRED_BROWSER_MS, now - UNPAIRED_BROWSER_MS)
      .map((row) => row.id as string);
    for (const id of stale) this.deleteBrowser(id);
    return { sessions: expired, browsers: stale };
  }
  /**
   * Removes OAuth identities with no pairing and no authorization code still waiting to be redeemed,
   * except `pending` ones whose authorization is still awaiting approval.
   */
  pruneOAuthAgents(pending: Iterable<string> = []): void {
    const keep = new Set(pending);
    const orphans = this.db
      .prepare(
        `SELECT id FROM oauth_agents WHERE NOT EXISTS (SELECT 1 FROM pairings p WHERE p.agent_id=oauth_agents.id)
         AND NOT EXISTS (SELECT 1 FROM oauth_codes c
           WHERE c.agent_id=oauth_agents.id AND c.grant_id IS NULL AND c.expires_at>?)`,
      )
      .all(this.now())
      .map((row) => String(row.id))
      .filter((id) => !keep.has(id));
    const remove = this.db.prepare('DELETE FROM oauth_agents WHERE id=?');
    for (const id of orphans) remove.run(id);
  }
}
