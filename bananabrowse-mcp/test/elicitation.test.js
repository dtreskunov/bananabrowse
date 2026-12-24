import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask } from '../elicitation.js';
import { CancelledNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { start, paired, FakeExtension, DESCRIPTION, delay } from './helpers.js';

const page = (key) => ({ key, title: `Synthetic page ${key}`, url: `https://example.test/${key}` });
function pendingPrompt(agent) {
  let answer;
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  // Record cancellations directly: SDK 1.32.1 clients ignore cancellation of request ID 0.
  const cancelled = new Set();
  agent.client.setNotificationHandler(CancelledNotificationSchema, (notification) => {
    cancelled.add(notification.params.requestId);
  });
  agent.onElicitation((request, extra) => {
    started({ request: request.params, requestId: extra.requestId });
    return new Promise((resolve) => {
      answer = resolve;
    });
  });
  return { ready, cancelled, answer: (result) => answer(result) };
}
async function session(fixture) {
  const { agent, extension } = await paired(fixture);
  const pending = agent.call('request_session', { browser_id: extension.browser_id, purpose: 'Synthetic task' });
  await extension.approveNext([page(1), page(2)]);
  return { agent, extension, session: await pending };
}

test('pairing elicits through the MCP transport without a local proposal or automatic consent', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const extension = new FakeExtension(fixture.base);
  await extension.register();
  await extension.connect();
  const agent = await fixture.mcp();
  const prompt = pendingPrompt(agent);
  const code = await extension.pairingCode();
  const call = agent.call('pair_browser', { code });
  const { request } = await prompt.ready;
  assert.equal(request.mode, 'form');
  assert.match(request.message, /Pair Atlas with browser/);
  assert(!request.message.includes(code));
  assert.deepEqual(request.requestedSchema.properties, {});
  assert.equal(fixture.store.paired('atlas', extension.browser_id), false);
  assert.equal(
    extension.messages.some((message) => message.type === 'pairing.proposal'),
    false,
  );
  prompt.answer({ action: 'accept', content: {} });
  assert.equal((await call).paired, true);
  await extension.next('pairing.completed');
  assert.equal(fixture.store.paired('atlas', extension.browser_id), true);
});

test('unsupported clients and older extensions fail before showing a local approval', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const extension = new FakeExtension(fixture.base, { extensionVersion: '0.9.0.6' });
  await extension.register();
  await extension.connect();
  const code = await extension.pairingCode();
  const unsupported = await fixture.mcp('atlas', { elicitation: false });
  await assert.rejects(unsupported.call('pair_browser', { code }), { code: 'ELICITATION_UNSUPPORTED' });
  const supported = await fixture.mcp();
  await assert.rejects(
    supported.call('pair_browser', { code }),
    (error) => error.code === 'CAPABILITY_UNAVAILABLE' && error.details.required_extension_version === '0.9.0.7',
  );
  assert.equal(
    extension.messages.some((message) => message.type === 'pairing.proposal'),
    false,
  );
});

test('session consent carries the cleanup choice and retry recovery does not prompt again', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const { agent, extension } = await paired(fixture);
  agent.onElicitation(async () => ({ action: 'accept', content: { close_on_completion: false } }));
  const args = { browser_id: extension.browser_id, purpose: 'Synthetic task', request_key: crypto.randomUUID() };
  const call = agent.rawCall('request_session', args);
  const { request } = await extension.approveNext([page(1)]);
  assert.equal(request.mcp_elicitation, true);
  assert.equal(request.close_on_completion, false);
  const result = await call;
  assert.equal(agent.prompts.length, 1);
  assert.deepEqual(await agent.rawCall('request_session', args), result);
  assert.equal(agent.prompts.length, 1);
  assert(!JSON.stringify(agent.prompts).includes(result.session_token));
  assert(!JSON.stringify(agent.prompts).includes(args.request_key));
});

test('declining or cancelling session elicitation does not create tabs or dispatch a browser prompt', async (t) => {
  for (const [action, code] of [
    ['decline', 'ACTION_DECLINED'],
    ['cancel', 'ACTION_CANCELLED'],
  ]) {
    const fixture = await start();
    t.after(() => fixture.close());
    const { agent, extension } = await paired(fixture);
    agent.onElicitation(async () => ({ action }));
    await assert.rejects(
      agent.call('request_session', {
        browser_id: extension.browser_id,
        purpose: 'Do not open',
      }),
      { code },
    );
    assert.equal(fixture.store.sessionsForAgent('atlas').length, 0);
    assert.equal(
      extension.messages.some((message) => message.type === 'session.request'),
      false,
    );
  }
});

test('missing or forged cleanup values cannot approve a session', async () => {
  for (const content of [undefined, {}, { close_on_completion: 'true' }, { close_on_completion: true, extra: true }]) {
    await assert.rejects(
      ask(async () => ({ action: 'accept', content }), 'Session', Date.now() + 1000, undefined, true),
      { code: 'INVALID_ELICITATION_RESPONSE' },
    );
  }
});

test('handoff completion waits on elicitation while sibling commands and browser heartbeats continue', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const { agent, extension, session: active } = await session(fixture);
  const prompt = pendingPrompt(agent);
  extension.serve((command) =>
    command.operation === 'request_handoff'
      ? { state: 'completed', user_confirmed: true }
      : { text: 'Sibling still works' },
  );
  const call = agent.call('request_handoff', {
    tab_id: active.tabs[0].tab_id,
    instructions: 'Review the synthetic tab.',
  });
  const { request } = await prompt.ready;
  assert.match(request.message, /Review the synthetic tab/);
  assert(!request.message.includes(active.session_token));
  assert.equal(
    (await agent.call('get_text', { tab_id: active.tabs[1].tab_id, description: DESCRIPTION })).text,
    'Sibling still works',
  );
  const conn = fixture.hub.online(extension.browser_id);
  fixture.hub.send(conn, { type: 'ping' });
  await extension.next('ping');
  prompt.answer({ action: 'accept' });
  assert.equal((await call).user_confirmed, true);
});

test('MCP cancellation cancels an outstanding browser handoff, never executing it', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const { agent, extension, session: active } = await session(fixture);
  const prompt = pendingPrompt(agent);
  let executed = false;
  extension.serve(() => {
    executed = true;
    return { user_confirmed: true };
  });
  const call = agent.call('request_handoff', { tab_id: active.tabs[0].tab_id, instructions: 'Do not continue.' });
  await prompt.ready;
  prompt.answer({ action: 'cancel' });
  await assert.rejects(call, { code: 'ACTION_CANCELLED' });
  await extension.next('command.cancel');
  assert.equal(executed, false);
});

test('tab closing cannot execute before consent and rejects changed inventory after consent', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const { agent, extension, session: active } = await session(fixture);
  const prompt = pendingPrompt(agent);
  let executed = false;
  extension.serve(() => {
    executed = true;
    return { closed: true };
  });
  const call = agent.call('close_tab', { tab_id: active.tabs[0].tab_id, description: DESCRIPTION });
  const { request } = await prompt.ready;
  assert.match(request.message, /Synthetic page 1/);
  assert.equal(executed, false);
  fixture.hub.findTarget({ agentId: 'atlas', sessionToken: active.session_token }, active.tabs[0].tab_id).url =
    'https://example.test/changed';
  prompt.answer({ action: 'accept', content: {} });
  await assert.rejects(call, { code: 'TARGET_STALE' });
  assert.equal(executed, false);
});

test('MCP sessions are agent-bound and browser disconnect aborts a pending session form', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const { agent, extension } = await paired(fixture);
  const transportId = agent.client.transport.sessionId;
  await fixture.mcp('orion');
  const foreign = await fetch(`${fixture.base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${fixture.tokens.get('orion')}`,
      'Mcp-Session-Id': transportId,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
  });
  assert.equal(foreign.status, 404);
  const prompt = pendingPrompt(agent);
  const call = agent.call('request_session', { browser_id: extension.browser_id, purpose: 'Disconnect test' });
  const { requestId } = await prompt.ready;
  extension.close();
  await assert.rejects(call, { code: 'BROWSER_OFFLINE' });
  await delay(20);
  assert(prompt.cancelled.has(requestId));
  prompt.answer({ action: 'accept', content: { close_on_completion: true } });
  assert.equal(fixture.store.sessionsForAgent('atlas').length, 0);
});

test('session consent expiry aborts the form and never dispatches browser work', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const { agent, extension } = await paired(fixture);
  const prompt = pendingPrompt(agent);
  const call = agent.call('request_session', {
    browser_id: extension.browser_id,
    purpose: 'Expire synthetic consent',
    timeout_seconds: 1,
  });
  const { requestId } = await prompt.ready;
  await assert.rejects(call, { code: 'COMMAND_EXPIRED' });
  await delay(20);
  assert(prompt.cancelled.has(requestId));
  assert.equal(fixture.hub.sessionRequests.size, 0);
  assert.equal(
    extension.messages.some((message) => message.type === 'session.request'),
    false,
  );
  prompt.answer({ action: 'accept', content: { close_on_completion: true } });
  assert.equal(fixture.store.sessionsForAgent('atlas').length, 0);
});

test('cancelling the originating MCP request revokes pending consent before any browser work', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const { agent, extension } = await paired(fixture);
  const prompt = pendingPrompt(agent);
  const controller = new AbortController();
  const call = agent.client.callTool(
    {
      name: 'request_session',
      arguments: {
        browser_id: extension.browser_id,
        purpose: 'Cancel synthetic consent',
        request_key: crypto.randomUUID(),
      },
    },
    undefined,
    { signal: controller.signal },
  );
  await prompt.ready;
  controller.abort();
  await assert.rejects(call);
  for (let attempt = 0; attempt < 50 && fixture.hub.sessionRequests.size; attempt++) await delay(10);
  assert.equal(fixture.hub.sessionRequests.size, 0);
  prompt.answer({ action: 'accept', content: { close_on_completion: true } });
  assert.equal(
    extension.messages.some((message) => message.type === 'session.request'),
    false,
  );
  assert.equal(fixture.store.sessionsForAgent('atlas').length, 0);
});

test('ending an MCP transport session removes its old ID and permits a fresh client', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const agent = await fixture.mcp();
  const transport = agent.client.transport;
  const id = transport.sessionId;
  await transport.terminateSession();
  const response = await fetch(`${fixture.base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${fixture.tokens.get('atlas')}`,
      'Mcp-Session-Id': id,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
  });
  assert.equal(response.status, 404);
  const fresh = await fixture.mcp();
  assert.notEqual(fresh.client.transport.sessionId, id);
  assert.equal((await fresh.client.listTools()).tools.length, 32);
});

test('cancelling pairing consent removes its waiter without granting browser authority', async (t) => {
  const fixture = await start();
  t.after(() => fixture.close());
  const extension = new FakeExtension(fixture.base);
  await extension.register();
  await extension.connect();
  const agent = await fixture.mcp();
  const prompt = pendingPrompt(agent);
  const code = await extension.pairingCode();
  const call = agent.call('pair_browser', { code });
  await prompt.ready;
  const entry = [...fixture.hub.codes.values()][0];
  const proposal = entry.proposal;
  assert.equal(proposal.waiters.size, 1);
  prompt.answer({ action: 'cancel' });
  await assert.rejects(call, { code: 'ACTION_CANCELLED' });
  assert.equal(proposal.waiters.size, 0);
  assert.equal(fixture.store.paired('atlas', extension.browser_id), false);
  assert.equal(entry.proposal, null);
});
