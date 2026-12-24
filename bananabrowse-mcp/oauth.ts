import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { validName } from '../shared/protocol.js';
import { fetchClientMetadata } from './client-metadata.js';
import type { Agent, Config } from './config.js';
import { Fault, audit, failureCode } from './errors.js';
import { json, readBody } from './http.js';
import type { Hub } from './hub.js';
import { RateLimiter } from './rate.js';
import { hash, token, type Store } from './store.js';

const ACCESS_MS = 600_000;
const GRANT_MS = 30 * 24 * 60 * 60_000;
const PENDING_MS = 300_000;
const CODE_MS = 120_000;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** A public client identified by its Client ID Metadata Document URL. */
interface Client {
  id: string;
  name: string;
  redirect_uris: string;
}
interface Pending {
  client: Client;
  redirect: string;
  challenge: string;
  state: string | null;
  csrf: string;
  expires: number;
}
interface Code {
  agent_id: string;
  browser_id: string;
  redirect_uri: string;
  challenge: string;
  expires_at: number;
  grant_id: string | null;
  client_id: string;
}
interface GrantToken {
  grant_id: string;
  client_id: string;
  agent_id: string;
  kind: string;
  used: number;
  expires_at: number;
  grant_expires: number;
}

class OAuthFault extends Fault {
  description: string;
  constructor(code: string, description: string, status = 400) {
    super(code, status);
    this.description = description;
  }
}
function check(value: unknown, code: string, description: string, status = 400): asserts value {
  if (!value) throw new OAuthFault(code, description, status);
}
function redirectUri(value: unknown): void {
  const url = typeof value === 'string' && value.length <= 2048 && !/[\s#]/.test(value) ? URL.parse(value) : null;
  check(
    url &&
      !url.username &&
      !url.password &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))),
    'invalid_client',
    'Redirect URIs must use HTTPS (HTTP is allowed only for loopback addresses), without credentials or fragments.',
  );
}
/** Client IDs are canonical HTTPS URLs with a path and no query, fragment or credentials. */
function clientIdUrl(value: string | null): URL {
  const url = value && value.length <= 2048 ? URL.parse(value) : null;
  check(
    url &&
      url.href === value &&
      url.protocol === 'https:' &&
      url.pathname !== '/' &&
      !url.username &&
      !url.password &&
      !/[?#]/.test(value),
    'invalid_client',
    'The client ID must be the HTTPS URL of a client metadata document.',
  );
  return url;
}
/** Validates a client ID metadata document fetched from `url`. */
function clientFromDocument(url: URL, doc: Record<string, unknown>): Client {
  check(doc.client_id === url.href, 'invalid_client', 'The metadata document does not match the client ID.');
  check(
    Array.isArray(doc.redirect_uris) && doc.redirect_uris.length > 0 && doc.redirect_uris.length <= 10,
    'invalid_client',
    'The metadata document must list 1 to 10 redirect URIs.',
  );
  for (const uri of doc.redirect_uris) redirectUri(uri);
  check(
    doc.client_name === undefined || validName(doc.client_name),
    'invalid_client',
    'Invalid client name in the metadata document.',
  );
  check(
    (doc.token_endpoint_auth_method ?? 'none') === 'none' &&
      doc.client_secret === undefined &&
      doc.client_secret_expires_at === undefined,
    'invalid_client',
    'Only public clients (token_endpoint_auth_method "none") are supported.',
  );
  check(
    doc.grant_types === undefined ||
      (Array.isArray(doc.grant_types) &&
        doc.grant_types.includes('authorization_code') &&
        doc.grant_types.every((value: unknown) => ['authorization_code', 'refresh_token'].includes(String(value)))),
    'invalid_client',
    'Unsupported grant types in the metadata document.',
  );
  check(
    doc.response_types === undefined ||
      (Array.isArray(doc.response_types) && doc.response_types.length === 1 && doc.response_types[0] === 'code'),
    'invalid_client',
    'Only the code response type is supported.',
  );
  return {
    id: url.href,
    name: (doc.client_name as string | undefined)?.trim() || url.host,
    redirect_uris: JSON.stringify(doc.redirect_uris),
  };
}
function unique(params: URLSearchParams): void {
  check(new Set(params.keys()).size === [...params.keys()].length, 'invalid_request', 'Duplicate parameters.');
}
async function form(req: IncomingMessage): Promise<URLSearchParams> {
  check(
    req.headers['content-type']?.split(';')[0].toLowerCase() === 'application/x-www-form-urlencoded',
    'invalid_request',
    'Expected application/x-www-form-urlencoded.',
    415,
  );
  const params = new URLSearchParams(await readBody(req, 16_384));
  unique(params);
  return params;
}
const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export class OAuth {
  private readonly pending = new Map<string, Pending>();
  private readonly rates: RateLimiter;
  private readonly now: () => number;
  private readonly fetchMetadata: (url: URL) => Promise<unknown>;
  private lastSweep = 0;
  readonly resource: string;
  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly hub: Hub,
  ) {
    this.now = config.now || Date.now;
    this.fetchMetadata = config.fetchClientMetadata || fetchClientMetadata;
    this.rates = new RateLimiter(this.now);
    this.resource = `${config.origin}/mcp`;
  }

  private client(id: string | null): Client {
    const client = id && this.store.db.prepare('SELECT id,name,redirect_uris FROM oauth_clients WHERE id=?').get(id);
    check(client, 'invalid_client', 'Unknown client.', 401);
    return client as unknown as Client;
  }
  /** Fetches, validates and caches the client's metadata document (CIMD). */
  private async verifiedClient(id: string | null): Promise<Client> {
    const url = clientIdUrl(id);
    this.rates.take('client-metadata:global', 120);
    const data = await this.fetchMetadata(url);
    check(
      data && typeof data === 'object' && !Array.isArray(data),
      'invalid_client',
      `Could not fetch a client metadata document from ${url.href}.`,
    );
    const client = clientFromDocument(url, data as Record<string, unknown>);
    check(
      this.store.db.prepare('SELECT 1 FROM oauth_clients WHERE id=?').get(client.id) ||
        Number(this.store.db.prepare('SELECT count(*) AS n FROM oauth_clients').get()!.n) < 10_000,
      'temporarily_unavailable',
      'Client capacity reached.',
      429,
    );
    this.store.db
      .prepare(
        `INSERT INTO oauth_clients(id,name,redirect_uris,fetched_at) VALUES(?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,redirect_uris=excluded.redirect_uris,fetched_at=excluded.fetched_at`,
      )
      .run(client.id, client.name, client.redirect_uris, this.now());
    return client;
  }
  private resourceMatches(params: URLSearchParams): void {
    check(!params.has('resource') || params.get('resource') === this.resource, 'invalid_target', 'Invalid resource.');
  }
  private sweep(): void {
    const now = this.now();
    for (const [id, row] of this.pending) if (row.expires <= now) this.pending.delete(id);
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    this.store.db.prepare('DELETE FROM oauth_codes WHERE expires_at<=?').run(now);
    this.store.db.prepare('DELETE FROM oauth_grants WHERE expires_at<=?').run(now);
    this.store.db.prepare("DELETE FROM oauth_tokens WHERE kind='access' AND expires_at<=?").run(now);
    this.store.db
      .prepare(
        `DELETE FROM oauth_clients WHERE fetched_at<=? AND NOT EXISTS
         (SELECT 1 FROM oauth_agents a WHERE a.client_id=oauth_clients.id)`,
      )
      .run(now - 24 * 60 * 60_000);
  }
  async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    const metadata = [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ].includes(path);
    if (!metadata && !['/oauth/authorize', '/oauth/token', '/oauth/revoke'].includes(path)) return false;
    try {
      this.sweep();
      this.rates.take(`oauth:${req.socket.remoteAddress}`, 120);
      this.rates.take('oauth:global', 1000);
      if (path !== '/oauth/authorize') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Methods': metadata ? 'GET, OPTIONS' : 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
          });
          res.end();
          return true;
        }
      }
      if (metadata) {
        check(req.method === 'GET', 'invalid_request', 'Method not allowed.', 405);
        json(
          res,
          200,
          path === '/.well-known/oauth-authorization-server'
            ? {
                issuer: this.config.origin,
                authorization_endpoint: `${this.config.origin}/oauth/authorize`,
                token_endpoint: `${this.config.origin}/oauth/token`,
                revocation_endpoint: `${this.config.origin}/oauth/revoke`,
                client_id_metadata_document_supported: true,
                response_types_supported: ['code'],
                grant_types_supported: ['authorization_code', 'refresh_token'],
                token_endpoint_auth_methods_supported: ['none'],
                revocation_endpoint_auth_methods_supported: ['none'],
                code_challenge_methods_supported: ['S256'],
                scopes_supported: ['mcp'],
                authorization_response_iss_parameter_supported: true,
              }
            : {
                resource: this.resource,
                authorization_servers: [this.config.origin],
                scopes_supported: ['mcp'],
                bearer_methods_supported: ['header'],
                resource_name: 'BananaBrowse',
              },
        );
      } else if (path === '/oauth/authorize') {
        check(['GET', 'POST'].includes(req.method!), 'invalid_request', 'Method not allowed.', 405);
        if (req.method === 'GET') await this.authorizationPage(res, url.searchParams);
        else await this.authorize(req, res);
      } else {
        check(req.method === 'POST' && !url.search, 'invalid_request', 'Expected POST without query parameters.', 405);
        const params = await form(req);
        const client = this.authenticateClient(req, params);
        if (path === '/oauth/token') this.exchange(res, client, params);
        else this.revoke(res, client, params);
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- OAuth HTTP boundary: failures are audited and returned as OAuth errors
    } catch (error) {
      audit('oauth_failure', { code: failureCode(error) });
      if (res.destroyed) return true;
      const fault =
        error instanceof OAuthFault
          ? error
          : error instanceof Fault && error.code === 'RATE_LIMITED'
            ? new OAuthFault('temporarily_unavailable', 'Too many requests.', 429)
            : error instanceof Fault && error.code === 'PAYLOAD_TOO_LARGE'
              ? new OAuthFault('invalid_request', 'Invalid request body.', error.status)
              : new OAuthFault('server_error', 'Authorization server error.', 500);
      if (path === '/oauth/authorize' && fault.code === 'invalid_client') {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>BananaBrowse can't verify this app</title><h1>BananaBrowse can't verify this app</h1>
<p>${escape(fault.description)}</p>
<p>BananaBrowse accepts only apps that publish an OAuth client metadata document. Return to the app and try again, or ask its developer to support client ID metadata documents.</p></html>`);
      } else json(res, fault.status, { error: fault.code, error_description: fault.description });
    }
    return true;
  }

  private async authorizationPage(res: ServerResponse, params: URLSearchParams): Promise<void> {
    unique(params);
    check(params.get('response_type') === 'code', 'unsupported_response_type', 'Only code is supported.');
    check(
      params.get('code_challenge_method') === 'S256' && CHALLENGE.test(params.get('code_challenge') || ''),
      'invalid_request',
      'PKCE with an S256 challenge is required.',
    );
    this.resourceMatches(params);
    check(!params.has('scope') || params.get('scope') === 'mcp', 'invalid_scope', 'Unsupported scope.');
    check((params.get('state')?.length || 0) <= 2048, 'invalid_request', 'State is too long.');
    check(this.pending.size < 1000, 'temporarily_unavailable', 'Too many pending authorizations.', 429);
    const client = await this.verifiedClient(params.get('client_id'));
    const redirect = params.get('redirect_uri');
    check(
      redirect && (JSON.parse(client.redirect_uris) as string[]).includes(redirect),
      'invalid_request',
      "The redirect URI is not listed in this client's metadata document.",
    );
    const id = token(),
      csrf = token(),
      nonce = token();
    this.pending.set(id, {
      client,
      redirect,
      challenge: params.get('code_challenge')!,
      state: params.get('state'),
      csrf,
      expires: this.now() + PENDING_MS,
    });
    res.setHeader(
      'Set-Cookie',
      `__Host-bb-oauth-${id}=${csrf}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=300`,
    );
    // no-referrer makes browsers send Origin: null on native form POSTs.
    res.setHeader('Referrer-Policy', 'strict-origin');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self' ${new URL(redirect).origin}; frame-ancestors 'none'; base-uri 'none'`,
    );
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>“${escape(client.name)}” wants to use BananaBrowse</title><style nonce="${nonce}">body{font:18px system-ui;max-width:36em;margin:4em auto;padding:1em}input,button{font:inherit;margin:.5em 0;padding:.5em}code{overflow-wrap:anywhere}</style>
<h1>“${escape(client.name)}” wants to use BananaBrowse</h1>
<p>This app is published at <strong>${escape(new URL(client.id).host)}</strong>. The app chose its name, and BananaBrowse can't verify it: anyone who can use ${escape(new URL(client.id).host)} may request access under any name.</p>
<p>Access will be sent to <code>${escape(redirect)}</code>. Continue only if you just started connecting this app in this browser, and never share your pairing code with anyone.</p>
<ol><li>Open your BananaBrowse extension window in this browser and click <strong>Pair an agent</strong>.</li>
<li>Enter the pairing code below and click Connect.</li><li>Return to the extension and <strong>Approve</strong> this app's request. Approval works only in the browser where this page is open. You still approve each browser session separately.</li></ol>
<form method="post" action="/oauth/authorize"><input type="hidden" name="request_id" value="${id}">
<input type="hidden" name="csrf" value="${csrf}"><label>Pairing code <input name="code" autocomplete="off" maxlength="32" required autofocus></label>
<p><button name="decision" value="approve">Connect</button> <button name="decision" value="deny" formnovalidate>Cancel</button></p></form></html>`);
  }
  private redirect(res: ServerResponse, pending: Pending, values: Record<string, string>): void {
    const url = new URL(pending.redirect);
    for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
    if (pending.state !== null) url.searchParams.set('state', pending.state);
    url.searchParams.set('iss', this.config.origin);
    res.writeHead(303, { Location: url.href });
    res.end();
  }
  private async authorize(req: IncomingMessage, res: ServerResponse): Promise<void> {
    check(req.headers.origin === this.config.origin, 'invalid_request', 'Invalid authorization origin.', 403);
    const params = await form(req),
      id = params.get('request_id') || '',
      pending = this.pending.get(id);
    check(pending && pending.expires > this.now(), 'invalid_request', 'Authorization request expired.');
    const cookies = (req.headers.cookie || '').split(';').map((value) => value.trim());
    check(
      params.get('csrf') === pending.csrf && cookies.includes(`__Host-bb-oauth-${id}=${pending.csrf}`),
      'invalid_request',
      'Invalid authorization form.',
      403,
    );
    check(['approve', 'deny'].includes(params.get('decision') || ''), 'invalid_request', 'Invalid decision.');
    this.pending.delete(id);
    res.setHeader('Set-Cookie', `__Host-bb-oauth-${id}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
    if (params.get('decision') === 'deny') {
      this.redirect(res, pending, { error: 'access_denied' });
      return;
    }
    this.client(pending.client.id);
    const abort = new AbortController();
    const closed = () => abort.abort(new Fault('COMMAND_CANCELLED'));
    res.once('close', closed);
    try {
      const { agent, browser_id } = await this.hub.authorizeOAuth(
        pending.client.id,
        params.get('code'),
        { redirect_uri: pending.redirect, cookie: `__Host-bb-oauth-${id}`, secret: pending.csrf },
        abort.signal,
      );
      check(!abort.signal.aborted, 'access_denied', 'Authorization cancelled.');
      const code = token();
      this.store.db
        .prepare(
          `INSERT INTO oauth_codes(hash,agent_id,browser_id,redirect_uri,challenge,expires_at) VALUES(?,?,?,?,?,?)`,
        )
        .run(hash(code), agent.id, browser_id, pending.redirect, pending.challenge, this.now() + CODE_MS);
      audit('oauth_authorized', { agent_id: agent.id });
      this.redirect(res, pending, { code });
    } catch (error) {
      if (
        error instanceof Fault &&
        ['ACTION_DECLINED', 'PAIRING_UNAVAILABLE', 'COMMAND_EXPIRED', 'COMMAND_CANCELLED', 'BROWSER_OFFLINE'].includes(
          error.code,
        )
      ) {
        audit('oauth_denied', { code: error.code });
        if (!res.destroyed) this.redirect(res, pending, { error: 'access_denied' });
      } else throw error;
    } finally {
      res.off('close', closed);
    }
  }

  private authenticateClient(req: IncomingMessage, params: URLSearchParams): Client {
    check(
      !req.headers.authorization && !params.has('client_secret'),
      'invalid_client',
      'Only public clients are supported.',
      401,
    );
    return this.client(params.get('client_id'));
  }
  private findToken(value: string | null): GrantToken | undefined {
    if (!value || value.length > 512) return undefined;
    return this.store.db
      .prepare(
        `SELECT t.*,g.expires_at AS grant_expires,a.client_id,a.id AS agent_id
         FROM oauth_tokens t JOIN oauth_grants g ON g.id=t.grant_id
         JOIN oauth_agents a ON a.id=g.agent_id WHERE t.hash=?`,
      )
      .get(hash(value)) as unknown as GrantToken | undefined;
  }
  authenticate(value: string | undefined): Agent | undefined {
    const row = this.findToken(value || null);
    if (
      !row ||
      row.kind !== 'access' ||
      row.expires_at <= this.now() ||
      row.grant_expires <= this.now() ||
      !this.store.browsersForAgent(row.agent_id).length
    )
      return undefined;
    return this.hub.agents.get(row.agent_id);
  }
  private issueTokens(grantId: string, expires: number): Record<string, string | number> {
    const access = token(),
      refresh = token(),
      now = this.now(),
      accessExpires = Math.min(now + ACCESS_MS, expires);
    const insert = this.store.db.prepare('INSERT INTO oauth_tokens(hash,grant_id,kind,expires_at) VALUES(?,?,?,?)');
    insert.run(hash(access), grantId, 'access', accessExpires);
    insert.run(hash(refresh), grantId, 'refresh', expires);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor((accessExpires - now) / 1000),
      refresh_token: refresh,
      scope: 'mcp',
    };
  }
  private exchange(res: ServerResponse, client: Client, params: URLSearchParams): void {
    this.resourceMatches(params);
    check(!params.has('scope') || params.get('scope') === 'mcp', 'invalid_scope', 'Unsupported scope.');
    const type = params.get('grant_type');
    check(
      type === 'authorization_code' || type === 'refresh_token',
      'unsupported_grant_type',
      'Unsupported grant type.',
    );
    check(
      Number(this.store.db.prepare('SELECT count(*) AS n FROM oauth_tokens').get()!.n) < 100_000,
      'temporarily_unavailable',
      'Token capacity reached.',
      429,
    );
    if (type === 'authorization_code') {
      const code = params.get('code') || '',
        verifier = params.get('code_verifier') || '';
      const row = this.store.db
        .prepare(`SELECT c.*,a.client_id FROM oauth_codes c JOIN oauth_agents a ON a.id=c.agent_id WHERE c.hash=?`)
        .get(hash(code)) as unknown as Code | undefined;
      check(
        row &&
          row.client_id === client.id &&
          row.redirect_uri === params.get('redirect_uri') &&
          row.expires_at > this.now() &&
          VERIFIER.test(verifier) &&
          createHash('sha256').update(verifier).digest('base64url') === row.challenge,
        'invalid_grant',
        'Invalid authorization code, redirect URI or PKCE verifier.',
      );
      if (row.grant_id) {
        this.store.db.prepare('DELETE FROM oauth_grants WHERE id=?').run(row.grant_id);
        throw new OAuthFault('invalid_grant', 'Authorization code has already been used.');
      }
      this.hub.pairAgent(row.agent_id, row.browser_id);
      const grantId = token(),
        expires = this.now() + GRANT_MS;
      const result = this.store.transaction(() => {
        this.store.db
          .prepare('INSERT INTO oauth_grants(id,agent_id,expires_at) VALUES(?,?,?)')
          .run(grantId, row.agent_id, expires);
        this.store.db.prepare('UPDATE oauth_codes SET grant_id=? WHERE hash=?').run(grantId, hash(code));
        return this.issueTokens(grantId, expires);
      });
      json(res, 200, result);
    } else {
      const refresh = params.get('refresh_token'),
        row = this.findToken(refresh);
      check(
        row &&
          row.client_id === client.id &&
          row.kind === 'refresh' &&
          row.expires_at > this.now() &&
          row.grant_expires > this.now(),
        'invalid_grant',
        'Invalid refresh token.',
      );
      if (row.used) {
        this.store.db.prepare('DELETE FROM oauth_grants WHERE id=?').run(row.grant_id);
        audit('oauth_refresh_reuse', { agent_id: row.agent_id });
        throw new OAuthFault('invalid_grant', 'Refresh token reuse revoked this authorization.');
      }
      const result = this.store.transaction(() => {
        this.store.db.prepare('UPDATE oauth_tokens SET used=1 WHERE hash=?').run(hash(refresh!));
        return this.issueTokens(row.grant_id, row.grant_expires);
      });
      json(res, 200, result);
    }
  }
  private revoke(res: ServerResponse, client: Client, params: URLSearchParams): void {
    check(params.has('token'), 'invalid_request', 'Token is required.');
    const row = this.findToken(params.get('token'));
    if (row?.client_id === client.id) {
      this.store.db.prepare('DELETE FROM oauth_grants WHERE id=?').run(row.grant_id);
      audit('oauth_revoked', { agent_id: row.agent_id });
    }
    res.writeHead(200);
    res.end();
  }
}
