import {
  VERSION,
  LIVENESS_MS,
  SESSION_TAB_LIMIT,
  SESSION_CONCURRENCY,
  HUMAN_WAIT_MS,
  EXECUTION_MS,
  registerPayload,
  tokenPayload,
  connectPayload,
  serviceOrigin,
  sign,
  pairingCode,
  validBrowserInfo,
  validDescription,
  validOperationArgs,
  navigationUrl,
  navigableUrl,
  inspectionErrorDetails,
  waitErrorDetails,
  agentColor,
  type GroupColor,
  validName,
  errorDetails,
} from '../../shared/protocol.js';
import { boundedResult, errorCode, fail, failure, id as validId, originList, protectedUnion } from './security.js';
import type { BrowserApi, IdentifiedTab } from './browser-api.js';
import { diagnosticDetails } from '../../shared/diagnostics.js';
import type { Wire } from '../../shared/protocol.js';
import type { BrowserAdapter, Grant } from './adapter.js';
import type { Identity } from './keys.js';

interface Agent {
  id: string;
  name: string;
  url?: string | null;
  color?: GroupColor;
}
interface Candidate {
  groupId: number;
  title: string;
  tab_count: number;
  matching: number;
}
interface Task {
  message: Wire;
  human: boolean;
  confirm: boolean;
  approved: boolean;
  deadline: number;
  documentGeneration: number | undefined;
  executing: boolean;
  cancelled: boolean;
  connection_id: string;
  preparing?: boolean;
  ready?: boolean;
  preview?: Wire;
  abort?: (() => void) | null;
  after?: () => Promise<void>;
}
interface Tab extends Grant {
  groupId: number | null;
  windowId: number;
  id: string | null;
  title: string;
  url: string;
  pageState: string;
  queue: Task[];
  documentGeneration: number;
  scriptWorldId: string;
}
interface Session {
  client_id: string;
  session_id: string | null;
  request_id?: string | null;
  agent_id: string;
  title: string;
  purpose: string;
  groupId: number | null;
  windowId?: number;
  state: string;
  tabs: Map<number, Tab>;
  tasks: Task[];
  running: number;
  creating: number;
  excluded: number;
  candidates?: Candidate[];
  startTabs?: number[];
  startUrls?: string[];
  startNavigation?: Map<number, string>;
  color?: GroupColor;
  painted?: `${chrome.tabGroups.Color}`;
  closeOnCompletion: boolean;
  createdTabs: Set<number>;
  lastActivityAt: number;
  stale: boolean;
  staleCollapsed: boolean;
  completing?: boolean;
  collapsing?: boolean;
}
interface SessionRequest {
  request_id: string;
  agent: Agent;
  purpose: string;
  urls: string[];
  title: string;
  expires_at: number;
  mcp_elicitation?: boolean;
}
interface Pairing {
  code: string;
  state: string;
  expires_at: number | null;
  /** `same_browser` is set for OAuth bootstrap: whether this browser opened the authorization page. */
  proposal: { request_id: string; agent: Agent; redirect_uri?: string; same_browser?: boolean } | null;
  /** The authorization page's consent cookie value, sent back as proof on approval; never shown. */
  consent?: string;
}
interface StorageArea {
  get(keys: string | string[]): Promise<Wire>;
  set(items: Wire): Promise<void>;
}
interface ControllerOptions {
  api: BrowserApi;
  adapter: BrowserAdapter;
  identity: Identity;
  storage: StorageArea;
  sessionStorage: StorageArea;
  browserName: string;
  extensionUrl: string;
  Socket?: typeof WebSocket;
  fetcher?: typeof fetch;
  now?: () => number;
  appWindowId?: number | null;
}

const FEED_LIMIT = 200;
const SYNC_KEEPALIVE_MS = 30 * 60_000;
const SESSION_IDLE_MS = 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONSENT_COOKIE = /^__Host-bb-oauth-[A-Za-z0-9_-]{16,128}$/;
const TAB_VALUE = 'bananabrowse';
const READ_OPERATIONS = [
  'get_text',
  'get_page_snapshot',
  'get_interactive_elements',
  'inspect_element',
  'inspect_form',
  'get_screenshot',
  'query_all',
];
// Individual/all-tab close requests need fresh approval; completion can use session-scoped user consent.
const CLOSE_OPERATIONS = ['close_tab', 'close_session'];
const MUTATIONS = ['navigate', 'click', 'type_text', 'select_option', 'set_checked', 'press_key'];

export function defaultBrowserName(
  browserName: string,
  platform: string = (globalThis.navigator as any)?.userAgentData?.platform || globalThis.navigator?.platform || '',
) {
  const os = /mac/i.test(platform)
    ? 'Mac'
    : /win/i.test(platform)
      ? 'Windows'
      : /linux/i.test(platform)
        ? 'Linux'
        : /cros/i.test(platform)
          ? 'ChromeOS'
          : 'this computer';
  return `${browserName === 'firefox' ? 'Firefox' : 'Chrome'} on ${os}`;
}

/** Candidate native groups for a session whose group IDs did not survive a browser restart. */
export function reattachCandidates(
  record: Wire,
  groups: chrome.tabGroups.TabGroup[],
  tabsByGroup: Map<number, chrome.tabs.Tab[]>,
): Candidate[] {
  const urls = new Set((record.tabs || []).map((tab: Wire) => tab.url));
  return groups
    .filter((group) => group.title === record.title)
    .map((group) => {
      const tabs = tabsByGroup.get(group.id) || [];
      return {
        groupId: group.id,
        title: group.title!,
        tab_count: tabs.length,
        matching: tabs.filter((tab) => urls.has(tab.url)).length,
      };
    })
    .sort((a, b) => b.matching - a.matching || b.tab_count - a.tab_count);
}

export class Controller {
  declare api: BrowserApi;
  declare adapter: BrowserAdapter;
  declare identityStore: Identity;
  declare storage: StorageArea;
  declare sessionStorage: StorageArea;
  declare browserName: string;
  declare Socket: typeof WebSocket;
  declare fetcher: typeof fetch;
  declare now: () => number;
  declare appWindowId: number | null;
  declare extension_origin: string;
  declare identity: Wire | null;
  declare phase: string;
  declare error: string | null;
  declare lastSetup: { origin: string; name: string } | null;
  declare socket: WebSocket | null;
  declare generation: number;
  declare connection: { connection_id: string } | null;
  declare lastPing: number;
  declare access: { token: string; expires_at: number } | null;
  declare reconnectDelay: number;
  declare reconnectTimer: any;
  declare closing: boolean;
  declare agents: Map<string, Agent>;
  declare sessions: Map<string, Session>;
  declare requests: Map<string, SessionRequest>;
  declare pairing: Pairing | null;
  declare handoffs: Map<string, { session: Session; tab: Tab; task: Task }>;
  declare closures: Map<string, { session: Session; task: Task }>;
  declare feed: Wire[];
  declare settings: { openAtStartup: boolean };
  declare protectedOrigins: string[];
  declare records: Wire[];
  declare knownTabs: Map<number, string>;
  declare lastInventory: string;
  declare lastSyncAt: number;
  declare flashOn: boolean;
  declare refreshing: Promise<void> | null;
  declare refreshQueued: boolean;
  declare listeners: Set<() => void>;
  declare endingTasks: Set<Promise<unknown>>;
  declare ready?: boolean;
  declare browserInfo?: Wire;
  declare timer?: any;
  declare persistTimer?: any;
  declare refreshTimer?: any;
  declare refreshCount?: number;
  declare menuSignature?: string;
  declare menuWork?: Promise<void>;

  constructor({
    api,
    adapter,
    identity,
    storage,
    sessionStorage,
    browserName,
    extensionUrl,
    Socket = WebSocket,
    fetcher = (...args: Parameters<typeof fetch>) => fetch(...args),
    now = () => Date.now(),
    appWindowId = null,
  }: ControllerOptions) {
    Object.assign(this, {
      api,
      adapter,
      identityStore: identity,
      storage,
      sessionStorage,
      browserName,
      Socket,
      fetcher,
      now,
      appWindowId,
    });
    const url = new URL(extensionUrl);
    this.extension_origin = `${url.protocol}//${url.host}`;
    this.identity = null;
    this.phase = 'loading';
    this.error = null;
    this.lastSetup = null;
    this.socket = null;
    this.generation = 0;
    this.connection = null;
    this.lastPing = 0;
    this.access = null;
    this.reconnectDelay = 1000;
    this.reconnectTimer = null;
    this.closing = false;
    this.agents = new Map();
    this.sessions = new Map();
    this.requests = new Map();
    this.pairing = null;
    this.handoffs = new Map();
    this.closures = new Map();
    this.feed = [];
    this.settings = { openAtStartup: false };
    this.protectedOrigins = [];
    this.records = [];
    this.knownTabs = new Map();
    this.lastInventory = '';
    this.lastSyncAt = 0;
    this.flashOn = false;
    this.refreshing = null;
    this.refreshQueued = false;
    this.listeners = new Set();
    this.endingTasks = new Set();
    this.adapter.onWarning = (error) => console.warn('BananaBrowse:', errorCode(error));
    this.adapter.onTabEvent = (tabId, event, destination) => this.tabEvent(tabId, event, destination);
  }

  // ---------- observation ----------
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  changed() {
    for (const listener of this.listeners) listener();
    void this.updateBadge().catch(() => {});
  }
  report(error: unknown) {
    this.error = errorCode(error);
    console.error('BananaBrowse:', this.error);
    this.changed();
  }
  addFeed(entry: Wire) {
    const existing = entry.id && this.feed.find((item) => item.id === entry.id);
    if (existing) Object.assign(existing, entry, { updated_at: this.now() });
    else if (!entry.description) return;
    else this.feed.push({ id: entry.id || crypto.randomUUID(), time: this.now(), updated_at: this.now(), ...entry });
    this.feed = this.feed.slice(-FEED_LIMIT);
    this.persistSoon();
  }
  persistSoon() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persist().catch((error) => this.report(error));
    }, 200);
  }
  async persist() {
    const records = [...this.sessions.values()]
      .filter((session) => session.session_id || session.state === 'pending')
      .map((session) => ({
        client_id: session.client_id,
        session_id: session.session_id,
        agent_id: session.agent_id,
        title: session.title,
        groupId: session.groupId,
        closeOnCompletion: session.closeOnCompletion === true,
        lastActivityAt: session.lastActivityAt,
        stale: session.stale === true,
        staleCollapsed: session.staleCollapsed === true,
        tabs: session.startTabs
          ? session.startTabs.map((key) => ({ key, id: null, url: 'about:blank', created: true }))
          : [...session.tabs.values()].map((tab) => ({
              key: tab.tabId,
              id: tab.id,
              url: tab.url,
              created: session.createdTabs?.has(tab.tabId) === true,
            })),
      }));
    // Unconfirmed sessions keep their previous record so a later reattach can still match tabs.
    const keep = this.records.filter((record) => this.sessions.get(record.client_id)?.state === 'unconfirmed');
    this.records = [...records.filter((record) => !keep.some((old) => old.client_id === record.client_id)), ...keep];
    await this.storage.set({ sessions: this.records, feed: this.feed, settings: this.settings });
  }

  snapshot() {
    const agentsById = this.agents;
    const sessionView = (session: Session) => {
      const agent = agentsById.get(session.agent_id) || { id: session.agent_id, name: session.agent_id };
      return {
        client_id: session.client_id,
        session_id: session.session_id,
        agent,
        title: session.title,
        purpose: session.purpose,
        state: session.state,
        stale: session.stale === true,
        close_on_completion: session.closeOnCompletion === true,
        candidates: session.candidates || [],
        tabs: [...session.tabs.values()].map((tab) => ({
          tabId: tab.tabId,
          id: tab.id,
          title: tab.title,
          url: tab.url,
          page_state: tab.pageState,
          working: tab.queue.some((task) => task.executing && !task.human),
          help: tab.queue.some((task) => task.human),
        })),
        excluded: session.excluded || 0,
      };
    };
    return {
      phase: this.phase,
      error: this.error,
      browser: this.browserName,
      identity: this.identity?.browser_id
        ? { origin: this.identity.origin, name: this.identity.name, browser_id: this.identity.browser_id }
        : null,
      last_setup: this.lastSetup,
      agents: [...this.agents.values()],
      sessions: [...this.sessions.values()].filter((session) => session.state !== 'pending').map(sessionView),
      requests: [...this.requests.values()].filter((request) => !request.mcp_elicitation),
      pairing: this.pairing
        ? {
            code: this.pairing.code,
            state: this.pairing.state,
            expires_at: this.pairing.expires_at,
            proposal: this.pairing.proposal || null,
          }
        : null,
      handoffs: [...this.handoffs.values()].map(({ session, tab, task }) => ({
        request_id: task.message.request_id,
        agent: agentsById.get(session.agent_id) || { name: session.agent_id },
        session_title: session.title,
        tab_title: tab.title,
        tabId: tab.tabId,
        instructions: task.message.args.instructions,
        mcp_elicitation: task.message.mcp_elicitation === true,
      })),
      closures: [...this.closures.values()].map(({ session, task }) => {
        const one = task.message.operation === 'close_tab';
        const tabs = one
          ? ([this.sessionTab(session, task.message.args.tab_id)].filter(Boolean) as Tab[])
          : [...session.tabs.values()];
        return {
          request_id: task.message.request_id,
          agent: agentsById.get(session.agent_id) || { name: session.agent_id },
          kind: one ? 'tab' : 'session',
          session_title: session.title,
          description: task.message.description,
          tabs: tabs.map((t) => ({ tabId: t.tabId, title: t.title, url: t.url })),
          excluded: one ? 0 : session.excluded || 0,
        };
      }),
      feed: this.feed.slice(-100),
      settings: { ...this.settings },
      pending_count: this.pendingCount(),
    };
  }
  pendingCount() {
    return (
      this.handoffs.size +
      this.closures.size +
      this.requests.size +
      (this.pairing?.proposal ? 1 : 0) +
      [...this.sessions.values()].filter((session) => session.state === 'unconfirmed').length
    );
  }
  async updateBadge() {
    const action = this.api.action;
    const count = this.pendingCount();
    await action.setBadgeText({ text: count ? String(count) : '' });
    await action.setBadgeBackgroundColor({ color: '#be6824' });
    await action.setTitle({
      title: count
        ? `BananaBrowse: ${count} item(s) need your attention`
        : this.phase === 'online'
          ? 'BananaBrowse: connected'
          : 'BananaBrowse',
    });
  }

  // ---------- startup ----------
  async initialize() {
    this.browserInfo = await this.adapter.browserInfo();
    if (!validBrowserInfo(this.browserInfo)) fail('INVALID_MESSAGE');
    const saved = await this.storage.get(['feed', 'settings', 'sessions', 'lastSetup']);
    this.feed = Array.isArray(saved.feed) ? saved.feed.slice(-FEED_LIMIT) : [];
    this.settings = { openAtStartup: saved.settings?.openAtStartup === true };
    this.records = Array.isArray(saved.sessions) ? saved.sessions.slice(0, 64) : [];
    this.lastSetup = saved.lastSetup || null;
    await this.adapter.initialize();
    this.listen();
    this.timer = setInterval(() => {
      void this.tick().catch((error) => this.report(error));
    }, 1000);
    try {
      this.identity = (await this.identityStore.load()) as Wire | null;
      // eslint-disable-next-line no-catch-all/no-catch-all -- a corrupt identity must surface as an error and fall back to setup, not stop startup
    } catch (error) {
      this.identity = null;
      this.report(error);
    }
    if (this.identity?.browser_id) this.connect();
    else this.phase = 'setup';
    this.changed();
  }
  listen() {
    const refresh = () => this.scheduleRefresh();
    const { tabs, tabGroups } = this.api;
    tabs.onCreated.addListener(refresh);
    tabs.onRemoved.addListener(refresh);
    tabs.onAttached.addListener(refresh);
    tabs.onDetached.addListener(refresh);
    tabs.onUpdated.addListener((_id: number, change: Wire) => {
      if ('groupId' in change || 'title' in change || 'url' in change || 'status' in change) refresh();
    });
    tabGroups.onUpdated.addListener(refresh);
    tabGroups.onRemoved.addListener(refresh);
    tabGroups.onMoved?.addListener(refresh);
    const menus = this.api.menus || this.api.contextMenus;
    menus?.onClicked.addListener((info, tab) => {
      void this.menuClicked(info, tab).catch((error) => this.report(error));
    });
    this.api.notifications?.onClicked.addListener((id: string) => {
      void this.notificationClicked(id).catch((error) => this.report(error));
    });
  }

  // ---------- identity and connection ----------
  async http(path: string, body?: Wire): Promise<any> {
    const response = await this.fetcher(`${this.identity!.origin}${path}`, {
      method: body ? 'POST' : 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        'X-BananaBrowse-Extension-Origin': this.extension_origin,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const raw = await response.text();
    if (raw.length > 16_384) fail('INVALID_MESSAGE');
    let value: any;
    try {
      value = JSON.parse(raw);
    } catch {
      throw failure(response.ok ? 'INVALID_MESSAGE' : 'SERVICE_UNREACHABLE');
    }
    if (!response.ok) fail(value.error || 'SERVICE_UNREACHABLE');
    return value;
  }
  async setup({ domain, name }: { domain: string; name: string }) {
    let candidate = String(domain || '').trim();
    if (!candidate.includes('://')) candidate = `https://${candidate}`;
    const origin = serviceOrigin(candidate);
    if (!validName(name)) fail('INVALID_ARGUMENT');
    let metadata: any;
    try {
      const response = await this.fetcher(`${origin}/.well-known/bananabrowse`, {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      const raw = await response.text();
      if (!response.ok || raw.length > 4096) fail('INVALID_SERVICE');
      metadata = JSON.parse(raw);
    } catch (error: any) {
      throw failure(error.code === 'INVALID_SERVICE' ? error.code : 'SERVICE_UNREACHABLE');
    }
    if (metadata.service !== 'bananabrowse' || metadata.origin !== origin) fail('INVALID_SERVICE');
    if (metadata.protocol_version !== VERSION) fail('UPGRADE_REQUIRED');
    const record = await this.identityStore.create(origin);
    this.identity = record;
    try {
      const { nonce } = await this.http('/api/challenge');
      const data: Wire = { name: name.trim(), key_id: record.key_id, public_key: record.public_key, nonce };
      data.signature = await sign(
        record.privateKey,
        registerPayload({ ...data, origin, extension_origin: this.extension_origin }),
      );
      const result = await this.http('/api/browsers', data);
      validId(result.browser_id);
      Object.assign(record, { browser_id: result.browser_id, refresh_token: result.refresh_token, name: result.name });
      await this.identityStore.save(record);
      this.access = { token: result.access_token, expires_at: result.expires_at };
    } catch (error) {
      this.identity = null;
      throw error;
    }
    this.lastSetup = { origin, name: record.name };
    this.error = null;
    await this.storage.set({ lastSetup: this.lastSetup, sessions: [] });
    this.records = [];
    this.connect();
  }
  async accessToken() {
    if (this.access && this.access.expires_at > this.now() + 30_000) return this.access.token;
    const record = this.identity!;
    const { nonce } = await this.http('/api/challenge');
    const data: Wire = { browser_id: record.browser_id, refresh_token: record.refresh_token, nonce };
    data.signature = await sign(
      record.privateKey,
      tokenPayload({ ...data, origin: record.origin, key_id: record.key_id }),
    );
    const result = await this.http('/api/token', data);
    // Persist the rotated refresh token before anything else can fail.
    record.refresh_token = result.refresh_token;
    await this.identityStore.save(record);
    this.access = { token: result.access_token, expires_at: result.expires_at };
    return this.access.token;
  }
  async connect() {
    if (this.socket || this.closing || !this.identity?.browser_id) return;
    clearTimeout(this.reconnectTimer);
    const generation = ++this.generation;
    this.phase = 'connecting';
    this.changed();
    let accessToken: string;
    try {
      accessToken = await this.accessToken();
      // eslint-disable-next-line no-catch-all/no-catch-all -- connection boundary: every failure becomes an offline state with a retry
    } catch (error: any) {
      if (generation !== this.generation) return;
      if (error.code === 'NOT_AUTHORIZED') {
        await this.revoked();
        return;
      }
      this.phase = 'offline';
      this.error = errorCode(error) === 'OUTCOME_UNKNOWN' ? 'SERVICE_UNREACHABLE' : errorCode(error);
      this.scheduleReconnect();
      this.changed();
      return;
    }
    if (generation !== this.generation || this.socket) return;
    const socket = new this.Socket(`${this.identity!.origin.replace('https:', 'wss:')}/extension`);
    this.socket = socket;
    this.lastPing = this.now();
    let messages = Promise.resolve();
    socket.onopen = () => {
      if (!this.current(socket, generation)) return;
      socket.send(
        JSON.stringify({ type: 'hello', version: VERSION, access_token: accessToken, browser_info: this.browserInfo }),
      );
    };
    socket.onmessage = (event) => {
      messages = messages
        .then(() => this.receive(event.data, socket, generation))
        .catch((error) => {
          this.report(error);
          if (['NOT_AUTHORIZED', 'INVALID_MESSAGE', 'UPGRADE_REQUIRED'].includes(errorCode(error)))
            this.lost(socket, generation);
        });
    };
    socket.onclose = socket.onerror = () => this.lost(socket, generation);
  }
  current(socket: WebSocket, generation: number) {
    return this.socket === socket && this.generation === generation;
  }
  scheduleReconnect() {
    if (this.closing || !this.identity?.browser_id) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30_000);
  }
  retry() {
    this.reconnectDelay = 1000;
    clearTimeout(this.reconnectTimer);
    void this.connect();
  }
  lost(socket: WebSocket, generation: number) {
    if (!this.current(socket, generation)) return;
    this.socket = null;
    this.connection = null;
    this.ready = false;
    this.generation++;
    socket.close();
    this.phase = this.identity?.browser_id ? 'offline' : 'setup';
    // Keeps the offline notice up across reconnect attempts; welcome clears it.
    if (!['UPGRADE_REQUIRED', 'NOT_AUTHORIZED', 'INVALID_SERVICE'].includes(this.error!))
      this.error = 'BROWSER_OFFLINE';
    this.lastInventory = '';
    for (const request of this.requests.keys()) this.clearNotification(`bananabrowse-request-${request}`);
    this.requests.clear();
    if (this.pairing) {
      this.pairing = null;
      this.clearNotification('bananabrowse-pairing');
    }
    for (const session of this.sessions.values()) {
      for (const tab of session.tabs.values())
        for (const task of [...tab.queue]) {
          this.finishTask(session, tab, task, { code: task.executing ? 'OUTCOME_UNKNOWN' : 'BROWSER_OFFLINE' });
        }
      for (const task of [...session.tasks]) this.finishTask(session, null, task, { code: 'BROWSER_OFFLINE' });
    }
    this.scheduleReconnect();
    this.changed();
  }
  async revoked() {
    this.closing = true;
    if (this.socket) this.lost(this.socket, this.generation);
    this.closing = false;
    clearTimeout(this.reconnectTimer);
    for (const session of [...this.sessions.values()]) await this.closeLocal(session, false);
    await this.identityStore.clear().catch(() => {});
    this.identity = null;
    this.access = null;
    this.agents.clear();
    this.records = [];
    await this.storage.set({ sessions: [] });
    this.phase = 'setup';
    this.error = 'BROWSER_REVOKED';
    this.changed();
  }
  send(message: Wire) {
    if (!this.connection || this.socket?.readyState !== 1) fail('BROWSER_OFFLINE');
    this.socket!.send(JSON.stringify(message));
  }

  async receive(raw: unknown, socket: WebSocket, generation: number): Promise<void> {
    if (!this.current(socket, generation)) return;
    if (typeof raw !== 'string' || raw.length > 4 * 1024 * 1024) fail('INVALID_MESSAGE');
    const message = JSON.parse(raw);
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') fail('INVALID_MESSAGE');
    if (!this.connection) {
      if (message.type === 'challenge') {
        const signature = await sign(
          this.identity!.privateKey,
          connectPayload({
            origin: this.identity!.origin,
            nonce: message.nonce,
            browser_id: this.identity!.browser_id,
            connection_id: message.connection_id,
          }),
        );
        if (this.current(socket, generation)) socket.send(JSON.stringify({ type: 'proof', signature }));
        return;
      }
      if (message.type === 'welcome') return this.welcome(message);
      if (message.type === 'error') {
        if (['NOT_AUTHORIZED', 'UPGRADE_REQUIRED'].includes(message.code)) this.access = null;
        fail(message.code === 'NOT_AUTHORIZED' ? 'NOT_AUTHORIZED' : message.code || 'NOT_AUTHORIZED');
      }
      fail('INVALID_MESSAGE');
    }
    this.lastPing = this.now();
    switch (message.type) {
      case 'ping':
        this.send({ type: 'pong' });
        if (this.now() - this.lastSyncAt >= SYNC_KEEPALIVE_MS) await this.sync(true);
        return;
      case 'sync.ack':
        return this.acknowledged(message);
      case 'agents':
        this.setAgents(message.agents);
        return;
      case 'browser':
        if (validName(message.name)) {
          this.identity!.name = message.name;
          await this.identityStore.save(this.identity!);
        }
        this.changed();
        return;
      case 'pairing.code.ok':
        if (this.pairing?.code === message.code) {
          this.pairing!.state = 'waiting';
          this.pairing!.expires_at = message.expires_at;
          this.changed();
        }
        return;
      case 'pairing.proposal':
        return this.proposal(message);
      case 'pairing.completed':
        this.pairing = null;
        this.clearNotification('bananabrowse-pairing');
        this.changed();
        return;
      case 'session.request':
        return this.sessionRequest(message);
      case 'session.request.cancel':
        return this.requestCancelled(message.request_id);
      case 'session.created':
        return this.sessionCreated(message);
      case 'session.end':
        return this.sessionEnded(message);
      case 'progress':
        return this.progress(message);
      case 'command':
        this.enqueue(message);
        return;
      case 'command.execute':
        void this.executeReady(message).catch((error) => this.report(error));
        return;
      case 'command.cancel':
        return this.cancelCommand(message);
      case 'revoked':
        return this.revoked();
      case 'sessions':
        return;
      case 'error':
        if (message.in_reply_to === 'pairing.code' && message.code === 'PAIRING_CODE_COLLISION' && this.pairing) {
          return this.startPairing();
        }
        this.report(Object.assign(new Error(message.code), { code: message.code }));
        return;
      default:
        fail('INVALID_MESSAGE');
    }
  }
  async welcome(message: Wire) {
    validId(message.browser_id);
    if (message.browser_id !== this.identity!.browser_id) fail('NOT_AUTHORIZED');
    this.connection = { connection_id: message.connection_id };
    // An inventory sent before reattach finishes would tell the server every session is gone.
    this.ready = false;
    this.phase = 'online';
    this.error = null;
    this.reconnectDelay = 1000;
    this.protectedOrigins = protectedUnion(this.identity!.origin, originList(message.protected_origins || []));
    if (validName(message.name) && message.name !== this.identity!.name) {
      this.identity!.name = message.name;
      await this.identityStore.save(this.identity!);
    }
    this.setAgents(message.agents);
    await this.reattach(Array.isArray(message.sessions) ? message.sessions : []);
    this.ready = true;
    await this.refresh();
    await this.sync(true);
    this.changed();
  }
  setAgents(agents: Wire[]) {
    if (!Array.isArray(agents)) fail('INVALID_MESSAGE');
    this.agents = new Map(
      agents
        .filter((agent) => agent && typeof agent.id === 'string')
        .map((agent) => [
          agent.id,
          {
            id: agent.id,
            name: String(agent.name || agent.id).slice(0, 80),
            url: typeof agent.url === 'string' ? agent.url : null,
            color: agent.color || agentColor(agent.id),
          },
        ]),
    );
    this.buildMenus();
    this.changed();
  }

  // ---------- reattach ----------
  async reattach(serverSessions: Wire[]) {
    const server = new Map<string, Wire>(
      serverSessions.filter((s) => UUID.test(s.client_id || '')).map((s) => [s.client_id, s]),
    );
    const run: Wire = await this.sessionStorage.get('run').catch(() => ({}));
    const sameRun = run.run === true;
    const groups = await this.api.tabGroups.query({});
    const groupIds = new Set<number | null>(groups.map((group) => group.id));
    const allTabs = await this.api.tabs.query({});
    const tabsByGroup = new Map<number, chrome.tabs.Tab[]>();
    for (const tab of allTabs)
      if (tab.groupId >= 0) {
        if (!tabsByGroup.has(tab.groupId)) tabsByGroup.set(tab.groupId, []);
        tabsByGroup.get(tab.groupId)!.push(tab);
      }
    // Firefox persists per-tab values across restarts; Chrome only keeps group IDs for one browser run.
    const located = new Map<
      string,
      { groups: Map<number, number>; tabs: Map<number, { id: string; created: boolean }> }
    >();
    if (this.api.sessions?.getTabValue) {
      for (const tab of allTabs) {
        if (tab.groupId < 0) continue;
        const value = await this.api.sessions
          .getTabValue<{ client_id: string; tab_id?: unknown; created?: unknown }>(tab.id!, TAB_VALUE)
          .catch(() => null);
        if (!value || !UUID.test(value.client_id || '')) continue;
        const entry = located.get(value.client_id) || { groups: new Map(), tabs: new Map() };
        entry.groups.set(tab.groupId, (entry.groups.get(tab.groupId) || 0) + 1);
        if (typeof value.tab_id === 'string')
          entry.tabs.set(tab.id, { id: value.tab_id, created: value.created === true });
        located.set(value.client_id, entry);
      }
    }
    for (const [clientId, local] of [...this.sessions]) {
      if (local.state === 'pending') {
        // The decision may have been committed while the connection dropped.
        if (server.has(clientId)) await this.commitPending(local, server.get(clientId)!.session_id);
        else await this.discardPending(local);
        continue;
      }
      if (!server.has(clientId)) {
        await this.closeLocal(local, true);
        continue;
      }
    }
    for (const [clientId, info] of server) {
      const existing = this.sessions.get(clientId);
      if (existing && existing.state === 'attached' && groupIds.has(existing.groupId)) {
        existing.session_id = info.session_id;
        continue;
      }
      if (existing?.state === 'unconfirmed') continue;
      const record = this.records.find((r) => r.client_id === clientId) || {
        client_id: clientId,
        title: info.title,
        tabs: [],
      };
      const base: Omit<Session, 'state' | 'groupId'> = {
        client_id: clientId,
        session_id: info.session_id,
        agent_id: info.agent_id,
        title: info.title,
        purpose: info.purpose,
        tabs: new Map(),
        tasks: [],
        running: 0,
        creating: 0,
        excluded: 0,
        closeOnCompletion: record.closeOnCompletion === true,
        createdTabs: new Set(),
        lastActivityAt: Number.isFinite(record.lastActivityAt) ? record.lastActivityAt : this.now(),
        stale: record.stale === true,
        staleCollapsed: record.staleCollapsed === true,
      };
      const found = located.get(clientId);
      let groupId: number | null = null;
      const knownTabs = new Map<number, string>();
      const claimed = new Set(
        [...this.sessions.values()].map((s) => s.groupId).filter((id) => id !== null && id !== undefined),
      );
      if (found) {
        const [candidate, tagged] = [...found.groups].sort((a, b) => b[1] - a[1])[0];
        // A tagged tab dragged into someone else's group must not pull that whole group into scope.
        if (!claimed.has(candidate) && tagged * 2 > (tabsByGroup.get(candidate) || []).length) {
          groupId = candidate;
          for (const [tabId, saved] of found.tabs) {
            if (!tabsByGroup.get(candidate)?.some((tab) => tab.id === tabId)) continue;
            knownTabs.set(tabId, saved.id);
            if (saved.created) base.createdTabs.add(tabId);
          }
        }
      } else if (sameRun && groupIds.has(record.groupId)) {
        groupId = record.groupId;
        for (const tab of record.tabs || []) {
          if (!tabsByGroup.get(record.groupId)?.some((current) => current.id === tab.key)) continue;
          if (typeof tab.id === 'string') knownTabs.set(tab.key, tab.id);
          if (tab.created === true) base.createdTabs.add(tab.key);
        }
      }
      if (groupId !== null) {
        const group = groups.find((g) => g.id === groupId)!;
        this.sessions.set(clientId, {
          ...base,
          state: 'attached',
          groupId,
          windowId: group.windowId,
          title: group.title || info.title,
        });
        for (const [key, value] of knownTabs) this.knownTabs.set(key, value);
        continue;
      }
      if (!sameRun || found) {
        const candidates = reattachCandidates(
          { ...record, title: record.title || info.title },
          groups,
          tabsByGroup,
        ).filter((candidate) => ![...this.sessions.values()].some((s) => s.groupId === candidate.groupId));
        if (candidates.length) {
          this.sessions.set(clientId, { ...base, state: 'unconfirmed', groupId: null, candidates });
          continue;
        }
      }
      // The group is gone: leaving it out of the next inventory ends the session server-side.
    }
    await this.sessionStorage.set({ run: true }).catch(() => {});
    this.buildMenus();
  }
  async confirmReattach(clientId: string, groupId: number) {
    const session = this.sessions.get(clientId);
    if (!session || session.state !== 'unconfirmed' || !session.candidates!.some((c) => c.groupId === groupId))
      fail('ACTION_EXPIRED');
    const group = await this.api.tabGroups.get(groupId);
    const record = this.records.find((r) => r.client_id === clientId);
    const tabs = await this.api.tabs.query({ groupId });
    const unused = [...(record?.tabs || [])];
    for (const tab of tabs) {
      const index = unused.findIndex((old) => old.url === tab.url);
      if (index >= 0) {
        const old = unused[index];
        if (typeof old.id === 'string') this.knownTabs.set(tab.id!, old.id);
        // URL matching restores access, not provenance: restored Chrome tabs need fresh close approval.
        unused.splice(index, 1);
      }
    }
    Object.assign(session, { state: 'attached', groupId, windowId: group.windowId, candidates: [] });
    await this.refresh();
    await this.sync(true);
  }
  async discardReattach(clientId: string) {
    const session = this.sessions.get(clientId);
    if (!session || session.state !== 'unconfirmed') fail('ACTION_EXPIRED');
    this.sessions.delete(clientId);
    this.records = this.records.filter((record) => record.client_id !== clientId);
    await this.persist();
    await this.sync(true);
    this.changed();
  }

  // ---------- inventory ----------
  scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      void this.refresh().catch((error) => this.report(error));
    }, 100);
  }
  async refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshQueued = true;
      return this.refreshing;
    }
    this.refreshCount = (this.refreshCount || 0) + 1;
    this.refreshing = (async () => {
      do {
        this.refreshQueued = false;
        for (const session of [...this.sessions.values()]) {
          if (session.state !== 'attached') continue;
          try {
            await this.scan(session);
            // eslint-disable-next-line no-catch-all/no-catch-all -- one broken session must not stop the scan of the others
          } catch (error) {
            this.report(error);
          }
        }
      } while (this.refreshQueued);
    })();
    try {
      await this.refreshing;
    } finally {
      this.refreshing = null;
    }
    this.persistSoon();
    await this.sync();
    this.changed();
  }
  async scan(session: Session) {
    if (session.completing) return;
    let group: chrome.tabGroups.TabGroup | null = null;
    try {
      group = await this.api.tabGroups.get(session.groupId!);
      // eslint-disable-next-line no-catch-all/no-catch-all -- tabGroups.get rejects untyped when the group is gone
    } catch {
      group = null;
    }
    if (session.completing) return;
    if (!group) {
      // The user closed or ungrouped the tab group: the session ends.
      this.addFeed({
        session_id: session.session_id,
        agent_id: session.agent_id,
        kind: 'session',
        description: `Session “${session.title}” ended: its tab group was closed.`,
        status: 'cancelled',
      });
      await this.closeLocal(session, false);
      return;
    }
    if (group.title && group.title !== session.title) session.title = group.title;
    session.windowId = group.windowId;
    const tabs = (await this.api.tabs.query({ groupId: session.groupId! })) as IdentifiedTab[];
    if (session.completing) return;
    for (const [tabId, tab] of [...session.tabs]) {
      if (!tabs.some((current) => current.id === tabId)) this.dropTab(session, tab, 'TAB_NOT_IN_SESSION');
    }
    let excluded = 0;
    for (const current of tabs) {
      const tracked = session.tabs.get(current.id);
      const currentUrl = current.pendingUrl || current.url || '';
      if (tracked) {
        await this.updateTab(tracked, current, currentUrl);
        continue;
      }
      if (!currentUrl) continue;
      const ordinary = navigableUrl(currentUrl, this.protectedOrigins) !== null;
      if (!ordinary && /^https?:/i.test(currentUrl)) {
        excluded++;
        continue;
      }
      if (session.tabs.size >= SESSION_TAB_LIMIT) {
        excluded++;
        continue;
      }
      for (const other of this.sessions.values()) {
        const moved = other !== session && other.tabs.get(current.id);
        if (moved) this.dropTab(other, moved, 'TAB_NOT_IN_SESSION');
      }
      await Promise.all([...this.endingTasks]);
      const tab: Tab = {
        tabId: current.id,
        groupId: session.groupId,
        windowId: current.windowId,
        id: this.knownTabs.get(current.id) || null,
        title: (current.title || 'New tab').slice(0, 160),
        url: currentUrl.slice(0, 2048),
        pageState: ordinary ? (current.status === 'loading' ? 'loading' : 'ready') : 'navigation_only',
        protected_origins: this.protectedOrigins,
        queue: [],
        documentGeneration: 0,
        scriptWorldId: `bananabrowse-${session.client_id}`,
      };
      const start = session.startNavigation?.get(current.id);
      if (start) {
        // Report the approved start URL from the first sync so agents can wait for it immediately.
        tab.navigation = { from: tab.url, url: start };
        tab.pageState = 'loading';
      }
      this.knownTabs.delete(current.id);
      await this.adapter.protect(tab.tabId, tab.protected_origins);
      if (ordinary) await this.adapter.attach(tab.tabId).catch((error) => this.report(error));
      if (this.sessions.get(session.client_id) !== session || session.state !== 'attached') {
        await this.adapter.release(tab.tabId);
        return;
      }
      session.tabs.set(tab.tabId, tab);
      if (tab.id) this.tagTab(session, tab);
    }
    session.excluded = excluded;
  }
  async updateTab(tab: Tab, current: Wire, currentUrl: string) {
    tab.windowId = current.windowId;
    if (!currentUrl) {
      tab.pageState = 'loading';
      return;
    }
    if (tab.navigation && !/^https?:/.test(currentUrl)) {
      tab.pageState = 'loading';
      return;
    }
    if (/^https?:/.test(currentUrl) && this.adapter.browserName === 'chrome' && !this.adapter.attached.has(tab.tabId)) {
      // Protected pages keep navigation-only scope; the guard blocks loading them.
      if (navigableUrl(currentUrl, this.protectedOrigins)) {
        try {
          await this.adapter.attach(tab.tabId);
          // eslint-disable-next-line no-catch-all/no-catch-all -- attach is retried on the next scan; tab state stays observable
        } catch {
          /* best effort */
        }
      }
    }
    tab.title = (current.title || 'Untitled').slice(0, 160);
    const navigatingOld = tab.navigation && currentUrl === tab.navigation.from && currentUrl !== tab.navigation.url;
    if (navigatingOld) return;
    tab.url = currentUrl.slice(0, 2048);
    if (!/^https?:/.test(currentUrl)) tab.pageState = 'navigation_only';
    else if (current.status === 'loading') tab.pageState = tab.pageState === 'unavailable' ? 'unavailable' : 'loading';
    else if (['loading', 'navigation_only'].includes(tab.pageState)) tab.pageState = 'ready';
  }
  tagTab(session: Session, tab: Tab) {
    if (!this.api.sessions?.setTabValue) return;
    void this.api.sessions
      .setTabValue(tab.tabId, TAB_VALUE, {
        client_id: session.client_id,
        tab_id: tab.id,
        created: session.createdTabs?.has(tab.tabId) === true,
      })
      .catch(() => {});
  }
  dropTab(session: Session, tab: Tab, code: string) {
    session.tabs.delete(tab.tabId);
    session.createdTabs?.delete(tab.tabId);
    for (const task of [...session.tasks]) {
      if (task.message.operation === 'close_tab' && task.message.args.tab_id === tab.id && !task.executing) {
        this.finishTask(session, null, task, { code: 'TAB_NOT_IN_SESSION' });
      }
    }
    for (const task of [...tab.queue])
      this.finishTask(session, tab, task, { code: task.executing ? 'OUTCOME_UNKNOWN' : code });
    if (this.api.sessions?.removeTabValue) void this.api.sessions.removeTabValue(tab.tabId, TAB_VALUE).catch(() => {});
    const cleanup = this.adapter.release(tab.tabId).catch((error) => this.report(error));
    this.endingTasks.add(cleanup);
    void cleanup.finally(() => this.endingTasks.delete(cleanup));
  }
  async closeLocal(session: Session, ungroup: boolean, closeTabIds: number[] = []) {
    if (this.sessions.get(session.client_id) === session) this.sessions.delete(session.client_id);
    for (const tab of [...session.tabs.values()]) this.dropTab(session, tab, 'SESSION_ENDED');
    for (const task of [...session.tasks]) this.finishTask(session, null, task, { code: 'SESSION_ENDED' });
    // Only user-approved tabs; anything else left in the group is just ungrouped. One by one: a batch
    // remove rejects entirely if any tab is already gone.
    await Promise.all(closeTabIds.map((id) => this.api.tabs.remove(id).catch(() => {})));
    if (ungroup && session.groupId !== null && session.groupId !== undefined) {
      const tabs = await this.api.tabs.query({ groupId: session.groupId }).catch(() => []);
      if (tabs.length)
        await this.api.tabs
          .ungroup(tabs.map((tab) => tab.id!) as [number, ...number[]])
          .catch((error: unknown) => this.report(error));
    }
    this.records = this.records.filter((record) => record.client_id !== session.client_id);
    this.buildMenus();
    this.persistSoon();
    this.changed();
  }
  inventory() {
    const groups: Wire[] = [];
    for (const session of this.sessions.values()) {
      if (session.state === 'pending') {
        groups.push({
          client_id: session.client_id,
          title: session.title,
          state: 'attached',
          request_id: session.request_id,
          tabs: [],
        });
        continue;
      }
      if (!session.session_id) continue;
      groups.push({
        client_id: session.client_id,
        title: session.title || 'BananaBrowse',
        state: session.state,
        tabs:
          session.state !== 'attached'
            ? []
            : [...session.tabs.values()]
                .sort((a, b) => a.tabId - b.tabId)
                .map((tab) => {
                  const url = tab.navigation?.url || tab.url;
                  const pageState = /^https?:/.test(url) ? tab.pageState : 'navigation_only';
                  return {
                    id: tab.id,
                    key: tab.tabId,
                    title: tab.title,
                    url,
                    page_state: pageState,
                    capabilities: ['navigation_only', 'unavailable'].includes(pageState)
                      ? ['navigate']
                      : this.adapter.capabilities(),
                  };
                }),
      });
    }
    return groups;
  }
  async sync(force = false) {
    if (!this.connection || !this.ready) return;
    const groups = this.inventory();
    const serialized = JSON.stringify(groups);
    if (!force && serialized === this.lastInventory) return;
    this.lastInventory = serialized;
    this.lastSyncAt = this.now();
    this.send({ type: 'sync', groups });
  }
  acknowledged(message: Wire) {
    if (!Array.isArray(message.assignments) || !Array.isArray(message.unknown)) fail('INVALID_MESSAGE');
    for (const assignment of message.assignments) {
      const session = this.sessions.get(assignment.client_id);
      const tab = session?.tabs.get(assignment.key);
      if (!tab || typeof assignment.id !== 'string') continue;
      tab.id = assignment.id;
      this.tagTab(session!, tab);
    }
    for (const clientId of message.unknown) {
      const session = this.sessions.get(clientId);
      // The server only reports a pending group as unknown once its request is gone.
      if (session?.state === 'pending') void this.discardPending(session);
      else if (session) void this.closeLocal(session, true);
    }
    // Tab IDs are now part of the inventory; record them so the next change carries them.
    this.lastInventory = JSON.stringify(this.inventory());
    this.persistSoon();
    this.changed();
  }

  // ---------- pairing ----------
  startPairing() {
    if (!this.connection) fail('BROWSER_OFFLINE');
    this.pairing = { code: pairingCode(), state: 'requesting', expires_at: null, proposal: null };
    this.send({ type: 'pairing.code', code: this.pairing.code });
    this.changed();
  }
  cancelPairing() {
    if (this.pairing && this.connection) this.send({ type: 'pairing.cancel' });
    this.pairing = null;
    this.clearNotification('bananabrowse-pairing');
    this.changed();
  }
  async proposal(message: Wire) {
    const pairing = this.pairing;
    if (!pairing || !UUID.test(message.request_id || '') || !message.agent?.id) return;
    const consentCookie =
      typeof message.consent_cookie === 'string' && CONSENT_COOKIE.test(message.consent_cookie)
        ? message.consent_cookie
        : undefined;
    const consent = consentCookie && (await this.consentCookie(consentCookie));
    if (this.pairing !== pairing) return;
    pairing.state = 'proposed';
    pairing.consent = consent || undefined;
    pairing.proposal = {
      request_id: message.request_id,
      agent: {
        id: message.agent.id,
        name: String(message.agent.name).slice(0, 80),
        url: message.agent.url || null,
      },
      ...(typeof message.redirect_uri === 'string' &&
      message.redirect_uri.length <= 2048 &&
      URL.canParse(message.redirect_uri)
        ? { redirect_uri: message.redirect_uri }
        : {}),
      ...(consentCookie ? { same_browser: !!consent } : {}),
    };
    this.notify(
      'bananabrowse-pairing',
      'Approve BananaBrowse pairing?',
      `${pairing.proposal.agent.name} wants to use this browser.`,
    );
    this.changed();
  }
  /** Reads the authorization page's HttpOnly consent cookie from any cookie store this extension can see. */
  async consentCookie(name: string): Promise<string | undefined> {
    const cookies = this.api.cookies;
    if (!cookies || !this.identity) return undefined;
    const url = `${this.identity.origin}/`;
    for (const store of await cookies.getAllCookieStores()) {
      const cookie = await cookies.get({ url, name, storeId: store.id });
      if (cookie?.value) return cookie.value;
    }
    return undefined;
  }
  decidePairing(approved: boolean) {
    const pairing = this.pairing;
    const proposal = pairing?.proposal;
    if (!proposal) fail('ACTION_EXPIRED');
    // An OAuth request started in another browser can only be declined.
    if (approved && proposal.same_browser === false) fail('NOT_AUTHORIZED');
    this.send({
      type: 'pairing.decision',
      request_id: proposal.request_id,
      approved,
      ...(approved && pairing.consent ? { consent: pairing.consent } : {}),
    });
    this.addFeed({
      kind: 'pairing',
      agent_id: proposal.agent.id,
      status: approved ? 'complete' : 'cancelled',
      description: approved
        ? pairing.consent
          ? `Approved ${proposal.agent.name}.`
          : `Paired with ${proposal.agent.name}.`
        : `Declined pairing with ${proposal.agent.name}.`,
    });
    this.pairing = null;
    this.clearNotification('bananabrowse-pairing');
    this.changed();
  }
  revokeAgent(agentId: string) {
    this.send({ type: 'pairing.revoke', agent_id: agentId });
    const agent = this.agents.get(agentId);
    this.addFeed({
      kind: 'pairing',
      agent_id: agentId,
      status: 'cancelled',
      description: `Unpaired ${agent?.name || agentId}. Its sessions ended.`,
    });
  }
  renameBrowser(name: string) {
    if (!validName(name)) fail('INVALID_ARGUMENT');
    this.send({ type: 'browser.rename', name: name.trim() });
  }
  async forget() {
    if (this.connection) this.send({ type: 'browser.forget' });
    for (const session of [...this.sessions.values()]) await this.closeLocal(session, true);
    await this.revoked();
    this.error = null;
    this.changed();
  }
  async setOpenAtStartup(value: boolean) {
    this.settings.openAtStartup = value === true;
    await this.persist();
    this.changed();
  }

  // ---------- session requests ----------
  sessionRequest(message: Wire) {
    if (!UUID.test(message.request_id || '') || !message.agent?.id || typeof message.purpose !== 'string')
      fail('INVALID_MESSAGE');
    const urls = Array.isArray(message.urls)
      ? message.urls.slice(0, SESSION_TAB_LIMIT).filter((url: unknown) => typeof url === 'string')
      : [];
    const request: SessionRequest = {
      request_id: message.request_id,
      agent: {
        id: message.agent.id,
        name: String(message.agent.name).slice(0, 80),
        url: message.agent.url || null,
        color: message.agent.color || agentColor(message.agent.id),
      },
      purpose: message.purpose.slice(0, 500),
      urls,
      title: String(message.title || message.agent.name).slice(0, 120),
      expires_at: message.expires_at,
      mcp_elicitation: message.mcp_elicitation === true,
    };
    this.requests.set(request.request_id, request);
    if (message.mcp_elicitation === true) {
      if (typeof message.close_on_completion !== 'boolean') fail('INVALID_MESSAGE');
      void this.openElicitedSession(request, message.close_on_completion);
      return;
    }
    this.notify(
      `bananabrowse-request-${request.request_id}`,
      `${request.agent.name} wants to open a browser session`,
      request.purpose.slice(0, 180),
    );
    this.changed();
  }
  async openElicitedSession(request: SessionRequest, closeOnCompletion: boolean) {
    try {
      if (!(await this.api.permissions.contains({ origins: ['http://*/*', 'https://*/*'] })))
        fail('PERMISSION_REQUIRED');
      if (!this.requests.has(request.request_id)) return;
      await this.approveSession(request.request_id, closeOnCompletion);
      // eslint-disable-next-line no-catch-all/no-catch-all -- async session boundary: report a typed failure without blocking heartbeats
    } catch (error) {
      this.requests.delete(request.request_id);
      if (this.connection)
        this.send({
          type: 'session.decision',
          request_id: request.request_id,
          approved: false,
          error: errorCode(error) === 'PERMISSION_REQUIRED' ? 'PERMISSION_REQUIRED' : 'OPERATION_FAILED',
        });
      this.report(error);
    }
  }
  async approveSession(requestId: string, closeOnCompletion = true) {
    const request = this.requests.get(requestId);
    if (!request || request.expires_at <= this.now()) fail('ACTION_EXPIRED');
    this.requests.delete(requestId);
    this.clearNotification(`bananabrowse-request-${requestId}`);
    const windowId = await this.adapter.lastNormalWindow();
    const count = Math.max(1, request.urls.length);
    const created: number[] = [];
    try {
      for (let index = 0; index < count; index++) {
        created.push((await this.api.tabs.create({ windowId, url: 'about:blank', active: false })).id!);
      }
      const groupId = await this.api.tabs.group({
        tabIds: created as [number, ...number[]],
        createProperties: { windowId },
      });
      await this.api.tabGroups.update(groupId, { title: request.title, color: request.agent.color, collapsed: false });
      const session: Session = {
        client_id: crypto.randomUUID(),
        session_id: null,
        request_id: requestId,
        agent_id: request.agent.id,
        title: request.title,
        purpose: request.purpose,
        groupId,
        windowId,
        state: 'pending',
        tabs: new Map(),
        tasks: [],
        running: 0,
        creating: 0,
        excluded: 0,
        startTabs: created,
        startUrls: request.urls,
        color: request.agent.color,
        closeOnCompletion,
        createdTabs: new Set(created),
        lastActivityAt: this.now(),
        stale: false,
        staleCollapsed: false,
      };
      if (!this.agents.has(request.agent.id)) this.agents.set(request.agent.id, request.agent);
      this.sessions.set(session.client_id, session);
      await this.persist();
      this.send({ type: 'session.decision', request_id: requestId, approved: true, client_id: session.client_id });
    } catch (error) {
      for (const [clientId, session] of this.sessions)
        if (session.request_id === requestId) {
          this.sessions.delete(clientId);
          this.records = this.records.filter((record) => record.client_id !== clientId);
        }
      if (created.length) await this.api.tabs.remove(created).catch(() => {});
      await this.persist().catch((failure) => this.report(failure));
      throw error;
    }
    this.changed();
  }
  declineSession(requestId: string) {
    if (!this.requests.delete(requestId)) fail('ACTION_EXPIRED');
    this.clearNotification(`bananabrowse-request-${requestId}`);
    this.send({ type: 'session.decision', request_id: requestId, approved: false });
    this.changed();
  }
  async requestCancelled(requestId: string) {
    if (this.requests.delete(requestId)) this.clearNotification(`bananabrowse-request-${requestId}`);
    const pending = [...this.sessions.values()].find(
      (session) => session.request_id === requestId && session.state === 'pending',
    );
    if (pending) await this.discardPending(pending);
    this.changed();
  }
  async sessionCreated(message: Wire) {
    const session = [...this.sessions.values()].find(
      (s) => s.request_id === message.request_id && s.state === 'pending',
    );
    if (!session || session.client_id !== message.client_id) return;
    validId(message.session_id);
    await this.commitPending(session, message.session_id);
  }
  async commitPending(session: Session, sessionId: string) {
    validId(sessionId);
    const urls = session.startUrls || [];
    session.startNavigation = new Map();
    (session.startTabs || []).forEach((tabId, index) => {
      if (index >= urls.length) return;
      try {
        session.startNavigation!.set(tabId, navigationUrl(urls[index], this.protectedOrigins));
        // eslint-disable-next-line no-catch-all/no-catch-all -- each start URL is independent; failures are reported, the rest still open
      } catch (error) {
        this.report(error);
      }
    });
    Object.assign(session, { session_id: sessionId, state: 'attached', request_id: null });
    delete session.startTabs;
    this.addFeed({
      session_id: session.session_id,
      agent_id: session.agent_id,
      kind: 'session',
      status: 'approved',
      description: `Session “${session.title}” started: ${session.purpose}`,
    });
    await this.refresh();
    // Protection is installed before any starting URL loads.
    for (const [tabId, url] of session.startNavigation) {
      const tab = session.tabs.get(tabId);
      if (!tab) continue;
      try {
        tab.navigation = { from: tab.navigation?.from ?? tab.url, url };
        tab.pageState = 'loading';
        await this.api.tabs.update(tabId, { url });
        // eslint-disable-next-line no-catch-all/no-catch-all -- each start URL is independent; failures are reported, the rest still open
      } catch (error) {
        this.report(error);
      }
    }
    delete session.startNavigation;
    delete session.startUrls;
    this.buildMenus();
    this.persistSoon();
    await this.sync(true);
    this.changed();
  }
  async discardPending(session: Session) {
    this.sessions.delete(session.client_id);
    // Only blank tabs exist before commit; nothing has loaded in them.
    if (session.startTabs?.length) await this.api.tabs.remove(session.startTabs).catch(() => {});
    this.changed();
  }
  async sessionEnded(message: Wire) {
    const session = this.sessions.get(message.client_id);
    if (!session) return;
    this.addFeed({
      session_id: session.session_id,
      agent_id: session.agent_id,
      kind: 'session',
      status: 'cancelled',
      description: `Session “${session.title}” ended. Its tabs stay open.`,
    });
    await this.closeLocal(session, true);
    await this.sync(true);
  }
  progress(message: Wire) {
    const session = this.findSession(message.session_id);
    if (typeof message.message !== 'string') fail('INVALID_MESSAGE');
    if (session) this.touchSession(session);
    this.addFeed({
      kind: 'progress',
      session_id: message.session_id,
      agent_id: message.agent_id,
      title: session?.title || null,
      description: message.message.slice(0, 500),
      status: 'info',
    });
    this.changed();
  }

  // ---------- commands ----------
  findSession(sessionId: string) {
    return [...this.sessions.values()].find((session) => session.session_id === sessionId) || null;
  }
  check(session: Session, tab: Tab | null | undefined, task: Task, after = false) {
    if (!this.connection || task.connection_id !== this.connection.connection_id) fail('BROWSER_OFFLINE');
    if (this.sessions.get(session.client_id) !== session || session.state !== 'attached') fail('SESSION_DETACHED');
    if (task.cancelled || (tab && session.tabs.get(tab.tabId) !== tab)) fail('TAB_NOT_IN_SESSION');
    if (task.deadline <= this.now()) fail(task.executing ? 'OUTCOME_UNKNOWN' : 'COMMAND_EXPIRED');
    if (
      tab &&
      task.documentGeneration !== tab.documentGeneration &&
      !['wait_for_page', 'request_handoff'].includes(task.message.operation) &&
      !(after && MUTATIONS.includes(task.message.operation))
    )
      fail('TARGET_STALE');
  }
  enqueue(message: Wire) {
    let session: Session | null, tab: Tab | null | undefined, task: Task;
    try {
      validId(message.request_id);
      session = this.findSession(message.session_id);
      if (!session || session.state !== 'attached') fail('SESSION_DETACHED');
      const create = message.operation === 'create_tab',
        ending = message.operation === 'end_session',
        confirm = CLOSE_OPERATIONS.includes(message.operation);
      const sessionCommand = create || confirm || ending;
      const human = message.operation === 'request_handoff';
      const elicited = message.mcp_elicitation === true;
      if (!message.args || typeof message.args !== 'object' || Array.isArray(message.args)) fail('INVALID_ARGUMENT');
      if (!human && !validDescription(message.description)) fail('INVALID_ARGUMENT');
      // Tab lifecycle commands queue on the session, not on a tab.
      tab = sessionCommand ? null : this.sessionTab(session, message.tab_id);
      if (!sessionCommand && !tab) fail('TAB_NOT_IN_SESSION');
      if (create) {
        if (Object.keys(message.args).some((key) => key !== 'url')) fail('INVALID_ARGUMENT');
        if (message.args.url !== undefined) navigationUrl(String(message.args.url), this.protectedOrigins);
      } else if (message.operation === 'close_tab') {
        if (Object.keys(message.args).some((key) => key !== 'tab_id')) fail('INVALID_ARGUMENT');
        if (!this.sessionTab(session, message.args.tab_id)) fail('TAB_NOT_IN_SESSION');
      } else if (message.operation === 'close_session') {
        if (Object.keys(message.args).length) fail('INVALID_ARGUMENT');
      } else if (ending) {
        if (Object.keys(message.args).some((key) => key !== 'keep_tabs') || typeof message.args.keep_tabs !== 'boolean')
          fail('INVALID_ARGUMENT');
      } else if (!validOperationArgs(message.operation, message.args)) fail('INVALID_ARGUMENT');
      const duration = message.wait_timeout_ms;
      if (!Number.isSafeInteger(duration) || duration <= 0 || duration > HUMAN_WAIT_MS) fail('INVALID_MESSAGE');
      task = {
        message,
        human,
        confirm,
        approved: elicited && confirm,
        deadline: this.now() + duration,
        documentGeneration: tab?.documentGeneration,
        executing: false,
        cancelled: false,
        connection_id: this.connection!.connection_id,
      };
      this.check(session, tab, task);
      const queue = tab?.queue || session.tasks;
      if (queue.length >= 16) fail('QUEUE_FULL');
      queue.push(task);
      this.touchSession(session);
      this.addFeed({
        id: message.request_id,
        kind: 'command',
        session_id: session.session_id,
        agent_id: session.agent_id,
        operation: message.operation,
        description: human ? message.args.instructions : message.description,
        title: tab?.title || session.title,
        status: human ? 'needs_help' : confirm ? 'needs_approval' : 'queued',
      });
      if (confirm && !elicited) {
        this.closures.set(message.request_id, { session, task });
        const agent = this.agents.get(session.agent_id)?.name || 'Your agent';
        const what =
          message.operation === 'close_tab'
            ? `“${this.sessionTab(session, message.args.tab_id)!.title || 'a tab'}”`
            : `${session.tabs.size} tab${session.tabs.size === 1 ? '' : 's'} of “${session.title}”`;
        this.notify(
          `bananabrowse-close-${message.request_id}`,
          `${agent} asks to close ${what}`,
          `${String(message.description).slice(0, 150)} — approve or keep open in the BananaBrowse window.`,
        );
      }
      if (human) {
        this.handoffs.set(message.request_id, { session, tab: tab!, task });
        this.notify(
          `bananabrowse-help-${message.request_id}`,
          `${this.agents.get(session.agent_id)?.name || 'Your agent'} needs your help`,
          String(message.args.instructions).slice(0, 180),
        );
      }
      this.drain(session);
      this.changed();
      // eslint-disable-next-line no-catch-all/no-catch-all -- command boundary: every failure becomes a result code for the service
    } catch (error) {
      this.result(message, { code: errorCode(error) });
    }
  }
  drain(session: Session) {
    if (session.state !== 'attached' || session.completing) return;
    const full = session.running >= SESSION_CONCURRENCY;
    for (const tab of [null, ...session.tabs.values()]) {
      const task = (tab?.queue || session.tasks)[0];
      if (
        !task ||
        task.preparing ||
        task.ready ||
        task.executing ||
        (task.human && task.message.mcp_elicitation !== true)
      )
        continue;
      // Close commands start only after the user approves them, and never wait for a page slot.
      if (task.confirm && !task.approved) continue;
      if (!task.confirm && full && task.message.operation !== 'end_session') continue;
      task.preparing = true;
      void this.prepare(session, tab, task).catch((error) => this.report(error));
    }
  }
  async prepare(session: Session, tab: Tab | null, task: Task) {
    try {
      this.check(session, tab, task);
      if (tab && !task.human) {
        task.preview = await this.adapter.prepareAction(tab, task.message.operation, task.message.args, () =>
          this.check(session, tab, task),
        );
        this.check(session, tab, task);
      }
      task.ready = true;
      this.addFeed({ id: task.message.request_id, status: task.human ? 'needs_help' : 'ready' });
      this.send({ type: 'command.ready', request_id: task.message.request_id });
      // eslint-disable-next-line no-catch-all/no-catch-all -- task boundary: every failure settles the task with a result code
    } catch (error: any) {
      if (tab && error.code === 'PAGE_UNAVAILABLE') {
        tab.pageState = 'unavailable';
        void this.sync();
      }
      this.finishTask(session, tab, task, {
        code: error.code === 'PAGE_UNAVAILABLE' ? 'DOCUMENT_NOT_CONTROLLABLE' : errorCode(error),
        ...inspectionErrorDetails(error),
        ...errorDetails(error),
        ...diagnosticDetails(error, { layer: 'extension', phase: 'preparation' }),
      });
    } finally {
      task.preparing = false;
    }
  }
  decideHandoff(requestId: string, action: string) {
    const entry = this.handoffs.get(requestId);
    if (!entry) fail('ACTION_EXPIRED');
    const { session, tab, task } = entry;
    if (task.message.mcp_elicitation === true) fail('INVALID_ARGUMENT');
    this.check(session, tab, task);
    if (action === 'cancel') {
      this.finishTask(session, tab, task, { code: 'ACTION_DECLINED' });
      return;
    }
    if (action !== 'done' || tab.queue[0] !== task) fail('INVALID_ARGUMENT');
    task.ready = true;
    this.send({ type: 'command.ready', request_id: requestId });
  }
  decideClose(requestId: string, approve: boolean) {
    const entry = this.closures.get(requestId);
    if (!entry) fail('ACTION_EXPIRED');
    const { session, task } = entry;
    this.check(session, null, task);
    if (!approve) {
      this.finishTask(session, null, task, { code: 'ACTION_DECLINED' });
      return;
    }
    this.closures.delete(requestId);
    this.clearNotification(`bananabrowse-close-${requestId}`);
    task.approved = true;
    this.addFeed({ id: requestId, status: 'approved' });
    this.drain(session);
    this.changed();
  }
  findTask(requestId: string) {
    for (const session of this.sessions.values()) {
      for (const tab of [null, ...session.tabs.values()]) {
        const task = (tab?.queue || session.tasks).find((task) => task.message.request_id === requestId);
        if (task) return { session, tab, task };
      }
    }
    return null;
  }
  cancelCommand(message: Wire) {
    const found = this.findTask(message.request_id);
    if (found)
      this.finishTask(found.session, found.tab, found.task, {
        code: found.task.executing ? 'OUTCOME_UNKNOWN' : 'COMMAND_CANCELLED',
      });
  }
  async executeReady(message: Wire) {
    const found = this.findTask(message.request_id);
    if (!found) return;
    const { session, tab, task } = found;
    const queue = tab?.queue || session.tasks;
    const unslotted = task.human || task.confirm || task.message.operation === 'end_session';
    if (
      queue[0] !== task ||
      !task.ready ||
      task.executing ||
      (task.confirm && !task.approved) ||
      (!unslotted && session.running >= SESSION_CONCURRENCY)
    ) {
      this.finishTask(session, tab, task, { code: 'QUEUE_FULL' });
      return;
    }
    if (
      !Number.isSafeInteger(message.execution_timeout_ms) ||
      message.execution_timeout_ms <= 0 ||
      message.execution_timeout_ms > (task.human ? HUMAN_WAIT_MS : EXECUTION_MS)
    )
      fail('INVALID_MESSAGE');
    task.deadline = this.now() + message.execution_timeout_ms;
    task.executing = true;
    this.addFeed({ id: task.message.request_id, status: 'running' });
    if (!unslotted) session.running++;
    let timer: ReturnType<typeof setTimeout> | undefined,
      after: (() => Promise<void>) | null | undefined = null;
    try {
      this.check(session, tab, task);
      let operation: unknown;
      if (task.human) operation = Promise.resolve({ state: 'completed', user_confirmed: true });
      else if (tab)
        operation = this.adapter.execute(
          tab,
          task.message.operation,
          task.message.args,
          (after) => this.check(session, tab, task, after),
          task.preview,
        );
      else if (task.message.operation === 'close_tab') operation = this.closeTab(session, task);
      else if (task.message.operation === 'close_session') operation = this.closeSession(session, task);
      else if (task.message.operation === 'end_session') operation = this.completeSession(session, task);
      else operation = this.createTab(session, task);
      const timeout = new Promise((_, reject) => {
        task.abort = () => reject(Object.assign(new Error('OUTCOME_UNKNOWN'), { code: 'OUTCOME_UNKNOWN' }));
        timer = setTimeout(task.abort, message.execution_timeout_ms);
      });
      const value = await Promise.race([operation, timeout]);
      this.check(session, tab, task, true);
      if (tab && task.message.operation === 'navigate') await this.sync();
      this.finishTask(session, tab, task, null, boundedResult(value));
      after = task.after;
      // eslint-disable-next-line no-catch-all/no-catch-all -- task boundary: every failure settles the task with a result code
    } catch (error: any) {
      if (tab && error.code === 'PAGE_UNAVAILABLE') {
        tab.pageState = 'unavailable';
        void this.sync();
      }
      this.finishTask(session, tab, task, {
        code: error.code === 'PAGE_UNAVAILABLE' ? 'DOCUMENT_NOT_CONTROLLABLE' : errorCode(error),
        ...inspectionErrorDetails(error),
        ...waitErrorDetails(error),
        ...errorDetails(error),
        ...(error.dispatch_status === 'not_dispatched' ? { dispatch_status: 'not_dispatched' } : {}),
        ...diagnosticDetails(error, { layer: 'extension', phase: 'execution' }),
      });
    } finally {
      clearTimeout(timer);
      task.abort = null;
      if (task.message.operation === 'end_session' && !after) session.completing = false;
      if (!unslotted) session.running--;
      this.drain(session);
      this.changed();
    }
    // Runs after the receipt so the closing command is not itself ended with the session.
    if (after) await after().catch((error) => this.report(error));
  }
  sessionTab(session: Session, id: unknown) {
    return [...session.tabs.values()].find((tab) => tab.id === id) || null;
  }
  async closeTab(session: Session, task: Task) {
    const tab = this.sessionTab(session, task.message.args.tab_id);
    if (!tab) fail('TAB_NOT_IN_SESSION');
    // The last tab takes the group with it, so the approved close ends the session.
    if (session.tabs.size === 1 && !session.creating) {
      task.after = () => this.endApprovedClose(session, [tab.tabId]);
      return { tab_id: tab.id, session_ended: true };
    }
    await this.api.tabs.remove(tab.tabId);
    if (session.tabs.get(tab.tabId) === tab) this.dropTab(session, tab, 'TAB_NOT_IN_SESSION');
    await this.sync(true);
    return { tab_id: tab.id, session_ended: false };
  }
  closeSession(session: Session, task: Task) {
    const tabIds = [...session.tabs.keys()];
    task.after = () => this.endApprovedClose(session, tabIds);
    return { tabs_closed: tabIds.length };
  }
  async completeSession(session: Session, task: Task) {
    session.completing = true;
    const closeTabs = session.closeOnCompletion === true && !task.message.args.keep_tabs;
    let closed = 0;
    if (closeTabs) {
      const tabs = await this.api.tabs.query({ groupId: session.groupId! });
      this.check(session, null, task);
      for (const tab of tabs) {
        if (!session.tabs.has(tab.id!) || !session.createdTabs?.has(tab.id!) || tab.pinned) continue;
        const current = await this.api.tabs.get(tab.id!);
        this.check(session, null, task);
        if (current.groupId !== session.groupId || current.pinned || !session.createdTabs.has(tab.id!)) continue;
        await this.api.tabs.remove(tab.id!);
        closed++;
      }
    }
    task.after = async () => {
      this.addFeed({
        session_id: session.session_id,
        agent_id: session.agent_id,
        kind: 'session',
        status: 'complete',
        description: `Session “${session.title}” finished. Completion cleanup ${closeTabs ? 'was approved when it opened' : 'kept its tabs open'}.`,
      });
      await this.closeLocal(session, true);
      await this.sync(true);
    };
    return { tabs_closed: closed };
  }
  async endApprovedClose(session: Session, tabIds: number[]) {
    this.addFeed({
      session_id: session.session_id,
      agent_id: session.agent_id,
      kind: 'session',
      status: 'cancelled',
      description: `Session “${session.title}” ended. You approved closing its tabs.`,
    });
    await this.closeLocal(session, true, tabIds);
    await this.sync(true);
  }
  async createTab(session: Session, task: Task) {
    if (session.tabs.size + session.creating >= SESSION_TAB_LIMIT) fail('TAB_LIMIT_REACHED');
    session.creating++;
    let created: IdentifiedTab;
    try {
      created = (await this.api.tabs.create({
        windowId: session.windowId,
        url: 'about:blank',
        active: false,
      })) as IdentifiedTab;
      (session.createdTabs ??= new Set()).add(created.id);
    } catch (error) {
      session.creating--;
      throw error;
    }
    try {
      this.check(session, null, task);
      await this.api.tabs.group({ groupId: session.groupId!, tabIds: [created.id] });
      this.check(session, null, task);
      await this.refresh();
      let tab = session.tabs.get(created.id);
      if (!tab) fail('TAB_NOT_IN_SESSION');
      if (task.message.args.url) {
        const url = navigationUrl(task.message.args.url, this.protectedOrigins);
        tab.navigation = { from: tab.url, url };
        tab.pageState = 'loading';
        await this.api.tabs.update(created.id, { url });
      }
      await this.sync(true);
      const deadline = this.now() + 5000;
      while (!tab.id) {
        this.check(session, null, task);
        if (this.now() >= deadline) fail('OUTCOME_UNKNOWN');
        await new Promise((resolve) => setTimeout(resolve, 25));
        tab = session.tabs.get(created.id);
        if (!tab) fail('TAB_NOT_IN_SESSION');
      }
      return { tab_id: tab.id };
    } catch (error) {
      session.createdTabs.delete(created.id);
      const tab = session.tabs.get(created.id);
      if (tab) this.dropTab(session, tab, 'TAB_NOT_IN_SESSION');
      await this.api.tabs.remove(created.id).catch(() => {});
      throw error;
    } finally {
      session.creating--;
    }
  }
  finishTask(session: Session, tab: Tab | null, task: Task, error: Wire | null, value?: unknown) {
    if (task.cancelled) return;
    if (this.sessions.get(session.client_id) === session && error?.code !== 'BROWSER_OFFLINE')
      this.touchSession(session);
    let status = 'complete';
    if (error?.code === 'OUTCOME_UNKNOWN') status = 'uncertain';
    else if (error && ['COMMAND_CANCELLED', 'ACTION_DECLINED', 'SESSION_ENDED', 'BROWSER_OFFLINE'].includes(error.code))
      status = 'cancelled';
    else if (error) status = 'failed';
    this.addFeed({ id: task.message.request_id, status, ...(error ? { code: error.code } : {}) });
    task.cancelled = true;
    task.abort?.();
    const queue = tab?.queue || session.tasks;
    const index = queue.indexOf(task);
    if (index >= 0) queue.splice(index, 1);
    this.result(task.message, error, value);
    if (this.handoffs.delete(task.message.request_id))
      this.clearNotification(`bananabrowse-help-${task.message.request_id}`);
    if (this.closures.delete(task.message.request_id))
      this.clearNotification(`bananabrowse-close-${task.message.request_id}`);
    if (tab && task.preview) void this.adapter.releaseAction(tab, task.preview).catch(() => {});
    this.drain(session);
    this.changed();
  }
  result(message: Wire, error: Wire | null, value?: unknown) {
    if (!this.connection) return;
    try {
      this.send({ type: 'result', request_id: message.request_id, ...(error ? { error } : { result: value }) });
      // eslint-disable-next-line no-catch-all/no-catch-all -- the socket can drop while sending; the failure is reported locally
    } catch (failure) {
      this.report(failure);
    }
  }
  tabEvent(tabId: number, event: string, destination?: string) {
    for (const session of this.sessions.values()) {
      const tab = session.tabs.get(tabId);
      if (!tab) continue;
      if (event === 'closed') {
        this.scheduleRefresh();
        continue;
      }
      if (event === 'protected_pending') {
        // The guard blocks the request; queued work for the old document can no longer be trusted.
        for (const task of [...tab.queue])
          if (!task.executing && !task.human) this.finishTask(session, tab, task, { code: 'HANDOFF_REQUIRED' });
        continue;
      }
      if (event !== 'navigation' && event !== 'navigation_pending') continue;
      // Firefox can report the new tab's initial about:blank load after a start URL navigation was requested.
      const initialBlank = destination === 'about:blank' && tab.navigation?.from === 'about:blank';
      if (event === 'navigation_pending' && !initialBlank) {
        tab.navigation = null;
        if (/^https?:/.test(destination || '')) {
          const url = navigableUrl(destination!, this.protectedOrigins);
          if (!url) continue;
          tab.navigation = { from: tab.url, url };
        }
      }
      tab.documentGeneration++;
      tab.pageState = 'loading';
      for (const task of [...tab.queue]) {
        if (task.executing || ['wait_for_page', 'request_handoff'].includes(task.message.operation)) continue;
        const freshRead =
          !task.ready &&
          READ_OPERATIONS.includes(task.message.operation) &&
          !task.message.args.ref &&
          !task.message.args.document;
        if (freshRead) task.documentGeneration = tab.documentGeneration;
        else this.finishTask(session, tab, task, { code: 'TARGET_STALE' });
      }
      this.scheduleRefresh();
    }
  }

  // ---------- native affordances ----------
  notify(id: string, title: string, message: string) {
    void this.api.notifications
      ?.create(id, { type: 'basic', iconUrl: this.api.runtime.getURL('icons/icon128.png'), title, message })
      .catch(() =>
        this.report(Object.assign(new Error('NOTIFICATION_UNAVAILABLE'), { code: 'NOTIFICATION_UNAVAILABLE' })),
      );
  }
  clearNotification(id: string) {
    void this.api.notifications?.clear(id).catch(() => {});
  }
  async focusApp() {
    if (this.appWindowId !== null) await this.api.windows.update(this.appWindowId, { focused: true });
  }
  async notificationClicked(id: string) {
    if (!id.startsWith('bananabrowse-')) return;
    const help = id.startsWith('bananabrowse-help-') && this.handoffs.get(id.slice('bananabrowse-help-'.length));
    if (help) await this.adapter.focusTab(help.tab.tabId).catch(() => {});
    await this.focusApp();
  }
  async focusTab(tabId: number) {
    await this.adapter.focusTab(tabId);
  }
  buildMenus() {
    const menus = this.api.menus || this.api.contextMenus;
    if (!menus) return;
    const sessions = [...this.sessions.values()].filter(
      (session) => session.state === 'attached' && session.session_id,
    );
    const signature = JSON.stringify(sessions.map((session) => [session.client_id, session.title]));
    if (signature === this.menuSignature) return;
    this.menuSignature = signature;
    const create = (properties: chrome.contextMenus.CreateProperties) =>
      new Promise<void>((resolve) => {
        menus.create(properties, () => {
          void this.api.runtime.lastError;
          resolve();
        });
      });
    this.menuWork = (this.menuWork || Promise.resolve())
      .then(async () => {
        await menus.removeAll();
        if (!sessions.length) return;
        const contexts: [`${chrome.contextMenus.ContextType}`] = this.browserName === 'firefox' ? ['tab'] : ['page'];
        await create({ id: 'bananabrowse-add', title: 'Add tab to BananaBrowse session', contexts });
        for (const session of sessions) {
          await create({
            id: `bananabrowse-add:${session.client_id}`,
            parentId: 'bananabrowse-add',
            title: session.title.slice(0, 60) || 'Session',
            contexts,
          });
        }
        await create({ id: 'bananabrowse-remove', title: 'Remove tab from BananaBrowse session', contexts });
      })
      .catch((error) => this.report(error));
  }
  async menuClicked(info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) {
    if (!tab || tab.id === undefined) return;
    const id = String(info.menuItemId);
    if (id === 'bananabrowse-remove') {
      if ([...this.sessions.values()].some((session) => session.tabs.has(tab.id!)))
        await this.api.tabs.ungroup([tab.id]);
      return;
    }
    if (!id.startsWith('bananabrowse-add:')) return;
    const session = this.sessions.get(id.slice('bananabrowse-add:'.length));
    if (!session || session.state !== 'attached') fail('SESSION_DETACHED');
    await this.api.tabs.group({ groupId: session.groupId!, tabIds: [tab.id] });
  }
  touchSession(session: Session) {
    session.lastActivityAt = this.now();
    session.stale = false;
    session.staleCollapsed = false;
    this.persistSoon();
  }
  async markIdleSessions() {
    const idle = (session: Session) =>
      session.state === 'attached' &&
      !session.completing &&
      !session.running &&
      !session.creating &&
      !session.tasks.length &&
      ![...session.tabs.values()].some((tab) => tab.queue.length) &&
      this.now() - session.lastActivityAt >= SESSION_IDLE_MS;
    for (const session of this.sessions.values()) {
      if (!idle(session)) continue;
      if (!session.stale) {
        session.stale = true;
        this.persistSoon();
        this.changed();
      }
      if (session.staleCollapsed || session.collapsing) continue;
      session.collapsing = true;
      try {
        const tabs = await this.api.tabs.query({ groupId: session.groupId! });
        if (tabs.some((tab) => tab.active)) {
          const window = await this.api.windows.get(session.windowId!);
          if (window.focused) continue;
        }
        if (!idle(session) || this.sessions.get(session.client_id) !== session) continue;
        await this.api.tabGroups.update(session.groupId!, { collapsed: true });
        if (idle(session)) session.staleCollapsed = true;
        this.persistSoon();
      } finally {
        session.collapsing = false;
      }
    }
  }
  async tick() {
    if (this.socket && this.connection && this.now() - this.lastPing >= LIVENESS_MS)
      this.lost(this.socket, this.generation);
    if (this.pairing?.expires_at && this.pairing.expires_at <= this.now()) {
      this.pairing = null;
      this.changed();
    }
    for (const [id, request] of this.requests)
      if (request.expires_at <= this.now()) {
        this.requests.delete(id);
        this.clearNotification(`bananabrowse-request-${id}`);
        this.changed();
      }
    for (const session of this.sessions.values())
      for (const tab of session.tabs.values()) {
        for (const task of [...tab.queue])
          if (task.deadline <= this.now()) {
            this.finishTask(session, tab, task, { code: task.executing ? 'OUTCOME_UNKNOWN' : 'COMMAND_EXPIRED' });
          }
      }
    await this.markIdleSessions();
    await this.paintGroups();
  }
  async paintGroups() {
    this.flashOn = !this.flashOn;
    const helping = new Set([...this.handoffs.values()].map((entry) => entry.session.client_id));
    for (const session of this.sessions.values()) {
      if (session.state !== 'attached') continue;
      const color = this.agents.get(session.agent_id)?.color || agentColor(session.agent_id);
      const desired = helping.has(session.client_id) && this.flashOn ? 'grey' : color;
      if (session.painted === desired) continue;
      session.painted = desired;
      await this.api.tabGroups.update(session.groupId!, { color: desired }).catch(() => {});
    }
  }
  /** Window closing: say goodbye so the server detaches sessions immediately. */
  shutdown() {
    this.closing = true;
    clearInterval(this.timer);
    clearTimeout(this.reconnectTimer);
    try {
      if (this.connection) this.send({ type: 'bye' });
      // eslint-disable-next-line no-catch-all/no-catch-all -- bye on window close is best effort; the service also detects the drop
    } catch {
      /* best effort */
    }
    this.socket?.close(1000, 'WINDOW_CLOSED');
    for (const session of this.sessions.values())
      for (const tab of session.tabs.values()) {
        void this.adapter.release(tab.tabId).catch(() => {});
      }
  }
}
