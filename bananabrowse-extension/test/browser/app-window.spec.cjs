const path = require('node:path');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { startService, description, root } = require('./v6-fixture.cjs');
const { exerciseActions } = require('./action-fixtures.cjs');
const localRequire = createRequire(path.join(root, 'bananabrowse-mcp/package.json'));
const { test, expect, chromium } = localRequire('@playwright/test');

test('v6 Chrome: app window setup, pairing, approved session, actions, handoff, close and reattach', async () => {
  test.setTimeout(180_000);
  const directory = path.join(root, 'bananabrowse-extension/.browser-artifacts/v6-chrome');
  await fs.rm(directory, { recursive: true, force: true });
  const service = await startService(directory);
  const extension = path.join(directory, 'extension');
  await fs.cp(path.join(root, 'dist/chrome'), extension, { recursive: true });
  const manifestPath = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  // Pre-grant site access so the real click-time permission request resolves without a native prompt.
  manifest.host_permissions = ['http://*/*', 'https://*/*'];
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp';
  let context;
  try {
    context = await chromium.launchPersistentContext(path.join(directory, 'profile'), {
      channel: 'chromium',
      headless: true,
      ignoreHTTPSErrors: true,
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
        '--ignore-certificate-errors',
        '--no-sandbox',
      ],
    });
    context.on('console', (message) => {
      if (message.type() === 'error') console.error('Extension console:', message.text());
    });
    const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`;
    const findApp = async () => {
      await expect.poll(() => context.pages().some((page) => page.url() === appUrl), { timeout: 15_000 }).toBe(true);
      return context.pages().find((page) => page.url() === appUrl);
    };
    // Installing opens the app window as a popup-type window.
    let app = await findApp();
    expect(await worker.evaluate(() => chrome.windows.getAll({ windowTypes: ['popup'] }).then((w) => w.length))).toBe(
      1,
    );

    await app.locator('#domain').fill(service.origin);
    await app.locator('#name').fill("Bob's Chrome");
    await app.getByRole('button', { name: 'Connect' }).click();
    await expect(app.locator('.app')).toHaveAttribute('data-phase', 'online', { timeout: 15_000 });
    // A healthy connection is silent: no header, browser name or server in the main view.
    await expect(app).toHaveTitle('BananaBrowse');
    await expect(app.locator('.strip, .connecting')).toHaveCount(0);
    await expect(app.getByText("Bob's Chrome")).toHaveCount(0);
    await expect(app.getByText(new URL(service.origin).host)).toHaveCount(0);
    await expect(app.getByRole('heading', { name: 'Pair your first agent' })).toBeVisible();

    await app.getByRole('button', { name: 'Pair an agent' }).click();
    await expect(app.getByText(/Expires in/)).toBeVisible();
    const code = (await app.locator('output.code').textContent()).trim();
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    // A relayed code: this browser never opened the authorization page, so it can only decline.
    const relayed = service.authorize(code).catch((error) => error);
    await expect(app.getByRole('heading', { name: 'Pair with “Atlas”?' })).toBeVisible();
    await expect(app.getByText("This request wasn't started in this browser.")).toBeVisible();
    await expect(app.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await app.getByRole('button', { name: 'Decline' }).click();
    expect((await relayed).message).toBe('Authorization was declined');

    await app.getByRole('button', { name: 'Pair an agent' }).click();
    const connecting = service.authorize((await app.locator('output.code').textContent()).trim(), (cookie) =>
      context.addCookies([{ ...cookie, secure: true, httpOnly: true, sameSite: 'Strict' }]),
    );
    await expect(app.getByRole('heading', { name: 'Pair with “Atlas”?' })).toBeVisible();
    await expect(app.getByText(/This app is published at atlas\.example\. The app chose its name/)).toBeVisible();
    await expect(app.getByText(/Access will be sent to atlas\.example\./)).toBeVisible();
    await app.getByRole('button', { name: 'Approve' }).click();
    const agent = await connecting;
    const [paired] = await agent.call('list_browsers');
    expect(paired).toMatchObject({ name: "Bob's Chrome", online: true });

    const requested = agent.call('request_session', {
      browser_id: paired.browser_id,
      purpose:
        'Check the disposable fixture page' +
        ' and then keep going with a deliberately long purpose that would not fit on a single line of the window'.repeat(
          3,
        ),
      urls: [service.pageUrl],
      title: 'Fixture task',
    });
    const sessionPrompt = await agent.nextPrompt();
    expect(sessionPrompt.message).toContain('Check the disposable fixture page');
    expect(sessionPrompt.message).toContain(service.pageUrl);
    expect(sessionPrompt.requestedSchema.properties.close_on_completion.default).toBe(true);
    expect(await worker.evaluate(() => chrome.tabGroups.query({}).then((groups) => groups.length))).toBe(0);
    await expect(app.getByRole('heading', { name: 'Atlas wants to open a session' })).toHaveCount(0);
    sessionPrompt.respond({ action: 'accept', content: { close_on_completion: true } });
    const session = await requested;
    expect(session).toMatchObject({ state: 'attached', title: 'Fixture task' });
    expect(session.tabs).toHaveLength(1);
    const tabId = session.tabs[0].tab_id;
    const group = await worker.evaluate(() =>
      chrome.tabGroups.query({ title: 'Fixture task' }).then((groups) => groups[0]),
    );
    const { agentColor } = await import(
      pathToFileURL(path.join(root, 'bananabrowse-mcp/dist/shared/protocol.js')).href
    );
    const agentGroupColor = agentColor(service.store.oauthAgents()[0].id);
    expect(group.color).toBe(agentGroupColor);
    expect(
      await worker.evaluate(
        (id) => chrome.tabs.query({ groupId: id }).then((tabs) => tabs.map((t) => t.active)),
        group.id,
      ),
    ).toEqual([false]);

    const call = (name, args = {}) => agent.raw(name, { tab_id: tabId, description, ...args });
    const waited = await call('wait_for_page');
    expect(waited.isError).not.toBe(true);
    await exerciseActions(call);
    await expect(app.locator('.agent-row')).toHaveCount(1);
    await expect(app.locator('.agent-row')).toContainText('Atlas');
    await expect(app.locator('.agent-row .agent-status')).toHaveText('1 session');
    await expect(app.getByText('Inactive')).toHaveCount(0);
    await expect(app.locator('.feed').first()).toBeVisible();

    const created = await agent.call('create_tab', {
      session_id: session.session_id,
      url: `${service.pageUrl}login`,
      description,
    });
    expect(created.tab_id).toMatch(/^t[0-9a-z]+$/);
    // A tab the user drags into the group is in scope too.
    await worker.evaluate(
      async ({ id, url }) => {
        const tab = await chrome.tabs.create({ url, active: false });
        await chrome.tabs.group({ groupId: id, tabIds: [tab.id] });
      },
      { id: group.id, url: `${service.pageUrl}login` },
    );
    await expect.poll(async () => (await agent.call('list_tabs', { session_id: session.session_id })).length).toBe(3);
    // Explicit MCP consent replaces the local Close/Keep open controls.
    const keep = agent.call('close_tab', { tab_id: created.tab_id, description }).catch((error) => error);
    const keepPrompt = await agent.nextPrompt();
    expect(keepPrompt.message).toContain(created.tab_id);
    await expect(app.getByRole('button', { name: 'Keep open' })).toHaveCount(0);
    keepPrompt.respond({ action: 'decline' });
    expect(await keep).toMatchObject({ code: 'ACTION_DECLINED' });
    expect((await agent.call('list_tabs', { session_id: session.session_id })).map((tab) => tab.tab_id)).toContain(
      created.tab_id,
    );
    const closing = agent.call('close_tab', { tab_id: created.tab_id, description });
    (await agent.nextPrompt()).respond({ action: 'accept', content: {} });
    expect(await closing).toEqual({ tab_id: created.tab_id, closed: true, session_ended: false });
    expect((await agent.call('list_tabs', { session_id: session.session_id })).map((tab) => tab.tab_id)).not.toContain(
      created.tab_id,
    );

    await agent.call('report_progress', { session_id: session.session_id, message: 'Fixture checks are halfway done' });
    await expect
      .poll(() =>
        app.evaluate(() => globalThis.bananabrowse.controller.snapshot().feed.map((entry) => entry.description)),
      )
      .toContain('Fixture checks are halfway done');
    await expect(app.getByText('Fixture checks are halfway done')).toBeVisible();

    const handoff = agent
      .call('request_handoff', {
        tab_id: tabId,
        instructions:
          'Confirm the fixture page looks right. ' +
          'Order #WN65795153 https://example.test/a/very/long/unbroken/path/'.repeat(4) +
          'x'.repeat(200),
      })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    await expect(app.getByRole('heading', { name: 'Atlas needs your help' })).toBeVisible();
    const handoffPrompt = await agent.nextPrompt();
    expect(handoffPrompt.message).toContain('Confirm the fixture page looks right');
    await expect(app.getByRole('button', { name: 'Done', exact: true })).toHaveCount(0);
    await expect(app.getByText("When you are done, respond in your agent's MCP elicitation form.")).toBeVisible();
    await expect(app.locator('.agent-row .agent-status')).toHaveText('Needs you');
    await expect(app).toHaveTitle('BananaBrowse (1)');
    // Long instructions, purposes and tab titles wrap or ellipsize; nothing scrolls sideways, even in a narrow window.
    expect(await app.locator('textarea').count()).toBe(0);
    for (const width of [900, 360]) {
      await app.setViewportSize({ width, height: 760 });
      expect(
        await app.evaluate(() =>
          [...document.querySelectorAll('main *')]
            .filter((element) => element.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
            .map((element) => element.className || element.tagName),
        ),
      ).toEqual([]);
      expect(
        await app.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      ).toBe(true);
    }
    await expect
      .poll(() => worker.evaluate((id) => chrome.tabGroups.get(id).then((g) => g.color), group.id), { timeout: 5000 })
      .toBe('grey');
    await expect.poll(() => worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('1');
    handoffPrompt.respond({ action: 'accept', content: {} });
    expect(await handoff).toEqual({ value: { state: 'completed', user_confirmed: true } });
    await expect
      .poll(() => worker.evaluate((id) => chrome.tabGroups.get(id).then((g) => g.color), group.id))
      .toBe(agentGroupColor);
    await expect(app).toHaveTitle('BananaBrowse');

    // Identity details live in Settings; pairing another agent starts from there too.
    await app.getByRole('button', { name: 'Settings' }).click();
    await expect(app.getByLabel('This browser')).toHaveValue("Bob's Chrome");
    await expect(app.locator('.settings').getByText(new URL(service.origin).host, { exact: true })).toBeVisible();
    await expect(app.getByRole('button', { name: '+ Pair an agent' })).toBeEnabled();
    await app.getByRole('button', { name: 'Close' }).click();
    await expect(app.getByRole('button', { name: '+ Pair' })).toBeEnabled();

    // Closing the window asks first, then ends the connection gracefully.
    const dialogs = [];
    app.on('dialog', (dialog) => {
      dialogs.push(dialog.type());
      void dialog.accept();
    });
    await app.close({ runBeforeUnload: true });
    await expect.poll(() => dialogs).toEqual(['beforeunload']);
    await expect.poll(async () => (await agent.call('list_browsers'))[0].online).toBe(false);
    expect((await agent.call('list_sessions'))[0].state).toBe('detached');
    await expect(agent.call('list_tabs', { session_id: session.session_id })).rejects.toMatchObject({
      code: 'BROWSER_OFFLINE',
    });
    // The extension's own debugger sessions are gone: detaching any session tab is refused.
    await expect
      .poll(() =>
        worker.evaluate(
          (id) =>
            chrome.tabs.query({ groupId: id }).then((tabs) =>
              Promise.all(
                tabs.map((tab) =>
                  chrome.debugger.detach({ tabId: tab.id }).then(
                    () => 'detached',
                    () => 'not-attached',
                  ),
                ),
              ),
            ),
          group.id,
        ),
      )
      .toEqual(['not-attached', 'not-attached']);
    await expect
      .poll(() => worker.evaluate(() => chrome.declarativeNetRequest.getSessionRules().then((r) => r.length)))
      .toBe(0);

    // Reopening reattaches the live group with the same tab IDs, without another approval.
    await worker.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('app.html'), type: 'popup' }));
    app = await findApp();
    await expect(app.locator('.app')).toHaveAttribute('data-phase', 'online', { timeout: 15_000 });
    await expect.poll(async () => (await agent.call('list_sessions'))[0]?.state).toBe('attached');
    const tabs = await agent.call('list_tabs', { session_id: session.session_id });
    expect(tabs.map((tab) => tab.tab_id)).toContain(tabId);
    expect(tabs).toHaveLength(2);
    expect((await agent.raw('get_text', { tab_id: tabId, description, selector: 'h1' })).isError).not.toBe(true);

    // A second app page is refused while one is open.
    const duplicate = await context.newPage();
    await duplicate.goto(appUrl);
    await expect(duplicate.getByRole('heading', { name: 'BananaBrowse is already open' })).toBeVisible();
    await duplicate.close();

    // Ungrouping the tabs ends the session; tabs stay open.
    const before = await worker.evaluate(() => chrome.tabs.query({}).then((tabs) => tabs.length));
    await worker.evaluate(
      (id) => chrome.tabs.query({ groupId: id }).then((tabs) => chrome.tabs.ungroup(tabs.map((t) => t.id))),
      group.id,
    );
    await expect.poll(async () => (await agent.call('list_sessions')).length).toBe(0);
    expect(await worker.evaluate(() => chrome.tabs.query({}).then((tabs) => tabs.length))).toBe(before);
    await expect(agent.call('get_text', { tab_id: tabId, description, selector: 'h1' })).rejects.toMatchObject({
      code: 'SESSION_ENDED',
    });
    await expect(app.locator('.agent-row .agent-status')).toHaveText('Idle');

    // A declined request creates nothing; completion honors the default-on user consent.
    const declined = agent
      .call('request_session', { browser_id: paired.browser_id, purpose: 'This one gets declined' })
      .then(
        () => null,
        (error) => error,
      );
    (await agent.nextPrompt()).respond({ action: 'decline' });
    expect(await declined).toMatchObject({ code: 'ACTION_DECLINED' });
    const second = agent.call('request_session', { browser_id: paired.browser_id, purpose: 'Second fixture session' });
    (await agent.nextPrompt()).respond({ action: 'accept', content: { close_on_completion: true } });
    const two = await second;
    const secondGroup = await worker.evaluate(() => chrome.tabGroups.query({}).then((groups) => groups[0]));
    const ownedTab = await worker.evaluate(
      (id) => chrome.tabs.query({ groupId: id }).then((tabs) => tabs[0].id),
      secondGroup.id,
    );
    const userTab = await worker.evaluate(async (id) => {
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
      await chrome.tabs.group({ groupId: id, tabIds: [tab.id] });
      return tab.id;
    }, secondGroup.id);
    await expect.poll(async () => (await agent.call('list_tabs', { session_id: two.session_id })).length).toBe(2);
    // Staleness is visible and collapses once, without closing tabs or overriding a manual expansion.
    await app.evaluate(async () => {
      const controller = globalThis.bananabrowse.controller;
      const session = [...controller.sessions.values()][0];
      session.lastActivityAt = Date.now() - 60 * 60_000;
      await controller.markIdleSessions();
    });
    await expect(app.getByText('Stale · 2 tabs')).toBeVisible();
    expect(
      await worker.evaluate((id) => chrome.tabGroups.get(id).then((group) => group.collapsed), secondGroup.id),
    ).toBe(true);
    await worker.evaluate((id) => chrome.tabGroups.update(id, { collapsed: false }), secondGroup.id);
    await app.evaluate(() => globalThis.bananabrowse.controller.markIdleSessions());
    expect(
      await worker.evaluate((id) => chrome.tabGroups.get(id).then((group) => group.collapsed), secondGroup.id),
    ).toBe(false);
    expect(await agent.call('end_session', { session_id: two.session_id })).toMatchObject({ tabs_closed: true });
    await expect.poll(() => worker.evaluate(() => chrome.tabGroups.query({}).then((g) => g.length))).toBe(0);
    expect(
      await worker.evaluate((id) => chrome.tabs.query({}).then((tabs) => tabs.some((tab) => tab.id === id)), ownedTab),
    ).toBe(false);
    expect(await worker.evaluate((id) => chrome.tabs.get(id).then((tab) => tab.groupId), userTab)).toBe(-1);
    await expect(app.locator('.requests')).toHaveCount(0);

    // Opting out preserves session-created tabs without a second prompt.
    const third = agent.call('request_session', { browser_id: paired.browser_id, purpose: 'Keep my result tabs' });
    (await agent.nextPrompt()).respond({ action: 'accept', content: { close_on_completion: false } });
    const three = await third;
    const keptTab = await worker.evaluate(() =>
      chrome.tabGroups.query({}).then(async ([group]) => (await chrome.tabs.query({ groupId: group.id }))[0].id),
    );
    expect(await agent.call('end_session', { session_id: three.session_id })).toMatchObject({ tabs_closed: false });
    await expect.poll(() => worker.evaluate((id) => chrome.tabs.get(id).then((tab) => tab.groupId), keptTab)).toBe(-1);

    // Only an abnormal connection is shown: the strip names the server, offers Retry and the title says offline.
    await service.close();
    await expect(app.locator('.strip')).toContainText(`Offline: can't reach ${new URL(service.origin).host}`, {
      timeout: 15_000,
    });
    await expect(app.locator('.strip')).toContainText("Agents can't reach this browser.");
    await expect(app.locator('.strip button')).toBeVisible();
    await expect(app).toHaveTitle('BananaBrowse: offline');
  } finally {
    process.env.TMPDIR = previousTmp;
    await context?.close().catch(() => {});
    await service.close();
  }
});

test('v6 Chrome new browser run (simulated): group IDs change, the user confirms the reattach and tab IDs survive', async () => {
  test.setTimeout(180_000);
  const directory = path.join(root, 'bananabrowse-extension/.browser-artifacts/v6-chrome-restart');
  await fs.rm(directory, { recursive: true, force: true });
  const service = await startService(directory);
  const extension = path.join(directory, 'extension');
  await fs.cp(path.join(root, 'dist/chrome'), extension, { recursive: true });
  const manifestPath = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.host_permissions = ['http://*/*', 'https://*/*'];
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp';
  const launch = () =>
    chromium.launchPersistentContext(path.join(directory, 'profile'), {
      channel: 'chromium',
      headless: true,
      ignoreHTTPSErrors: true,
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
        '--ignore-certificate-errors',
        '--no-sandbox',
      ],
    });
  let context;
  try {
    context = await launch();
    let worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`;
    const findApp = async () => {
      await expect.poll(() => context.pages().some((page) => page.url() === appUrl), { timeout: 15_000 }).toBe(true);
      return context.pages().find((page) => page.url() === appUrl);
    };
    let app = await findApp();
    await app.locator('#domain').fill(service.origin);
    await app.getByRole('button', { name: 'Connect' }).click();
    await expect(app.locator('.app')).toHaveAttribute('data-phase', 'online', { timeout: 15_000 });
    await app.getByRole('button', { name: 'Pair an agent' }).click();
    await expect(app.getByText(/Expires in/)).toBeVisible();
    const connecting = service.authorize((await app.locator('output.code').textContent()).trim(), (cookie) =>
      context.addCookies([{ ...cookie, secure: true, httpOnly: true, sameSite: 'Strict' }]),
    );
    await app.getByRole('button', { name: 'Approve' }).click();
    const agent = await connecting;
    const [paired] = await agent.call('list_browsers');
    const requested = agent.call('request_session', {
      browser_id: paired.browser_id,
      purpose: 'Survive a restart',
      urls: [service.pageUrl, `${service.pageUrl}login`],
      title: 'Restart task',
    });
    (await agent.nextPrompt()).respond({ action: 'accept', content: { close_on_completion: true } });
    const session = await requested;
    await expect
      .poll(async () =>
        (await agent.call('list_tabs', { session_id: session.session_id })).map((tab) => tab.url).sort(),
      )
      .toEqual([service.pageUrl, `${service.pageUrl}login`]);
    const before = await agent.call('list_tabs', { session_id: session.session_id });
    const oldGroup = await worker.evaluate(() =>
      chrome.tabGroups.query({ title: 'Restart task' }).then((g) => g[0].id),
    );
    // Idle windows must not loop on their own group/tab events, and records are saved before closing.
    const refreshes = await app.evaluate(() => globalThis.bananabrowse.controller.refreshCount);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await app.evaluate(() => globalThis.bananabrowse.controller.refreshCount)) - refreshes).toBeLessThanOrEqual(
      3,
    );
    expect(
      (await worker.evaluate(() => chrome.storage.local.get('sessions'))).sessions[0].tabs.map((tab) => tab.id).sort(),
    ).toEqual(before.map((tab) => tab.tab_id).sort());
    await app.close({ runBeforeUnload: false });
    await expect.poll(async () => (await agent.call('list_browsers'))[0].online).toBe(false);
    // Headless Chromium does not restore groups across a real restart, so reproduce what a restart changes:
    // a new browser run (session storage cleared) and the same tabs in a group with a new native ID.
    await worker.evaluate(async (id) => {
      await chrome.storage.session.remove('run');
      const tabs = await chrome.tabs.query({ groupId: id });
      await chrome.tabs.ungroup(tabs.map((tab) => tab.id));
      const group = await chrome.tabs.group({ tabIds: tabs.map((tab) => tab.id) });
      await chrome.tabGroups.update(group, { title: 'Restart task' });
    }, oldGroup);
    expect(
      await worker.evaluate(() => chrome.tabGroups.query({ title: 'Restart task' }).then((g) => g[0].id)),
    ).not.toBe(oldGroup);
    await worker.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('app.html'), type: 'popup' }));
    app = await findApp();
    await expect(app.getByRole('heading', { name: 'Reconnect “Restart task”?' })).toBeVisible({ timeout: 15_000 });
    expect((await agent.call('list_sessions'))[0].state).toBe('detached');
    await expect(agent.call('list_tabs', { session_id: session.session_id })).rejects.toMatchObject({
      code: 'SESSION_DETACHED',
    });
    await app.getByRole('button', { name: 'Reconnect' }).click();
    await expect.poll(async () => (await agent.call('list_sessions'))[0]?.state).toBe('attached');
    const after = await agent.call('list_tabs', { session_id: session.session_id });
    expect(after.map((tab) => [tab.tab_id, tab.url]).sort()).toEqual(before.map((tab) => [tab.tab_id, tab.url]).sort());
  } finally {
    process.env.TMPDIR = previousTmp;
    await context?.close().catch(() => {});
    await service.close();
  }
});
