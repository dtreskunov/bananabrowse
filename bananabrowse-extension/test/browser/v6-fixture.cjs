const path = require('node:path');
const fs = require('node:fs/promises');
const https = require('node:https');
const http = require('node:http');
const { createHash, randomBytes } = require('node:crypto');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { actionHtml, respondToForm } = require('./action-fixtures.cjs');

const root = path.resolve(__dirname, '../../..');
const localRequire = createRequire(path.join(root, 'bananabrowse-mcp/package.json'));
const { Client } = localRequire('@modelcontextprotocol/sdk/client/index.js');
const { ElicitRequestSchema } = localRequire('@modelcontextprotocol/sdk/types.js');
const { StreamableHTTPClientTransport } = localRequire('@modelcontextprotocol/sdk/client/streamableHttp.js');
const CLIENT_ID = 'https://atlas.example/client.json';
const REDIRECT = 'https://atlas.example/callback';
const description = 'Operate only this explicitly approved disposable browser fixture page';

/** Real v6 service over TLS (CA-signed for Firefox), a disposable page server and an MCP client. */
async function startService(directory) {
  await fs.mkdir(directory, { recursive: true });
  const run = (args) => execFileSync('openssl', args, { stdio: 'ignore' });
  run([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    path.join(directory, 'ca-key.pem'),
    '-out',
    path.join(directory, 'ca.pem'),
    '-days',
    '1',
    '-subj',
    '/CN=BananaBrowse v6 test CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  run([
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    path.join(directory, 'key.pem'),
    '-out',
    path.join(directory, 'server.csr'),
    '-subj',
    '/CN=127.0.0.1',
  ]);
  await fs.writeFile(
    path.join(directory, 'server.ext'),
    'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth',
  );
  run([
    'x509',
    '-req',
    '-in',
    path.join(directory, 'server.csr'),
    '-CA',
    path.join(directory, 'ca.pem'),
    '-CAkey',
    path.join(directory, 'ca-key.pem'),
    '-CAcreateserial',
    '-out',
    path.join(directory, 'cert.pem'),
    '-days',
    '1',
    '-extfile',
    path.join(directory, 'server.ext'),
  ]);
  const ca = (await fs.readFile(path.join(directory, 'ca.pem'), 'utf8')).replace(/-----[^-]+-----|\s/g, '');
  const { Store } = await import(
    pathToFileURL(path.join(root, 'bananabrowse-mcp/dist/bananabrowse-mcp/store.js')).href
  );
  const { createApp } = await import(
    pathToFileURL(path.join(root, 'bananabrowse-mcp/dist/bananabrowse-mcp/app.js')).href
  );
  const { tools } = await import(pathToFileURL(path.join(root, 'bananabrowse-mcp/dist/bananabrowse-mcp/mcp.js')).href);
  let app;
  const tls = https.createServer(
    {
      key: await fs.readFile(path.join(directory, 'key.pem')),
      cert: await fs.readFile(path.join(directory, 'cert.pem')),
    },
    (req, res) => app.server.listeners('request')[0](req, res),
  );
  tls.on('upgrade', (req, socket, head) => app.hub.upgrade(req, socket, head));
  await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));
  const origin = `https://127.0.0.1:${tls.address().port}`;
  const store = new Store(':memory:');
  app = createApp(store, {
    origin,
    protectedOrigins: [origin, 'https://control.test'],
    bind: '127.0.0.1',
    port: 0,
    fetchClientMetadata: async (url) =>
      url.href === CLIENT_ID
        ? { client_id: CLIENT_ID, client_name: 'Atlas', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }
        : undefined,
  });
  const address = await app.listen();
  const pages = http.createServer(async (req, res) => {
    if (await respondToForm(req, res)) return;
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/login') {
      res.end('<title>Fixture login</title><h1>Sign in here</h1>');
      return;
    }
    res.end('<title>Fixture task page</title><h1>Approved session fixture</h1>' + actionHtml);
  });
  await new Promise((resolve) => pages.listen(0, '127.0.0.1', resolve));
  const pageUrl = `http://127.0.0.1:${pages.address().port}/`;
  const clients = [];
  const mcp = async (accessToken) => {
    const prompts = [];
    const waiters = [];
    const client = new Client(
      { name: 'v6-browser-fixture', version: '1' },
      { capabilities: { elicitation: { form: {} } } },
    );
    client.setRequestHandler(
      ElicitRequestSchema,
      (request) =>
        new Promise((resolve) => {
          const prompt = { ...request.params, respond: resolve };
          const waiting = waiters.shift();
          if (waiting) waiting(prompt);
          else prompts.push(prompt);
        }),
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
      }),
    );
    clients.push(client);
    const sessionTokens = new Map();
    const tabTokens = new Map();
    const raw = async (name, args = {}) => {
      if (name === 'request_session') args = { request_key: crypto.randomUUID(), ...args };
      if (tools.find((tool) => tool.name === name)?.inputSchema.properties.session_token) {
        const sessionId =
          args.session_id ?? (typeof args.tab_id === 'string' ? store.tab(args.tab_id)?.session_id : undefined);
        args = {
          session_token: sessionTokens.get(sessionId) ?? tabTokens.get(args.tab_id) ?? 'x'.repeat(43),
          ...args,
        };
      }
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
      if (!result.isError) {
        const value = JSON.parse(result.content[0].text);
        if (name === 'request_session') {
          sessionTokens.set(value.session_id, value.session_token);
          for (const tab of value.tabs) tabTokens.set(tab.tab_id, value.session_token);
        } else if (name === 'list_tabs') {
          for (const tab of value) tabTokens.set(tab.tab_id, args.session_token);
        } else if (name === 'create_tab') tabTokens.set(value.tab_id, args.session_token);
      }
      return result;
    };
    const call = async (name, args = {}) => {
      const result = await raw(name, args);
      const value = JSON.parse(result.content[0].text);
      if (result.isError)
        throw Object.assign(new Error(`${name}: ${value.error}`), { code: value.error, details: value });
      return value;
    };
    const nextPrompt = () => {
      const prompt = prompts.shift();
      if (prompt) return Promise.resolve(prompt);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiting), 1);
          reject(new Error('Timed out waiting for MCP elicitation'));
        }, 15_000);
        const waiting = (value) => {
          clearTimeout(timer);
          resolve(value);
        };
        waiters.push(waiting);
      });
    };
    return { client, raw, call, nextPrompt };
  };
  /**
   * Runs Atlas's OAuth bootstrap with a pairing code from the extension window. Resolves with a
   * connected MCP client once the person approves the pairing card in the extension.
   * `installCookie({ name, value, url })` gives the browser under test the authorization page's
   * consent cookie, as if it had opened the page; omit it to simulate a relayed pairing code.
   */
  const authorize = async (code, installCookie) => {
    const base = `http://127.0.0.1:${address.port}`;
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const page = await fetch(`${base}/oauth/authorize?${params}`);
    if (page.status !== 200) throw new Error(`Authorization page failed: ${page.status}`);
    const html = await page.text();
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const [name, value] = cookie.split('=');
    await installCookie?.({ name, value, url: `${origin}/` });
    const response = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: origin,
        Cookie: cookie,
      },
      body: new URLSearchParams({
        request_id: /name="request_id" value="([^"]+)"/.exec(html)[1],
        csrf: /name="csrf" value="([^"]+)"/.exec(html)[1],
        decision: 'approve',
        code,
      }),
    });
    const authorizationCode = new URL(response.headers.get('location')).searchParams.get('code');
    if (!authorizationCode) throw new Error('Authorization was declined');
    const token = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        grant_type: 'authorization_code',
        code: authorizationCode,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
      }),
    });
    return mcp((await token.json()).access_token);
  };
  return {
    origin,
    ca,
    app,
    store,
    pageUrl,
    authorize,
    description,
    async close() {
      if (this.closed) return;
      this.closed = true;
      for (const client of clients) await client.close().catch(() => {});
      await app.close().catch(() => {});
      store.close();
      tls.closeAllConnections?.();
      tls.close();
      pages.close();
    },
  };
}

module.exports = { startService, description, root };
