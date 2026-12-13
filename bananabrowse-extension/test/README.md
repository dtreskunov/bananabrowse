# v6 tests

```sh
npm --prefix bananabrowse-mcp ci --ignore-scripts
npm --prefix bananabrowse-extension ci --ignore-scripts
npm --prefix bananabrowse-extension/ui ci --ignore-scripts
npm --prefix bananabrowse-mcp test          # service, extension unit and UI presentation tests
npm --prefix bananabrowse-mcp run build
npm --prefix bananabrowse-mcp run check
```

Use Podman with the pinned Playwright 1.65.2 image to test actual browsers, even
when no browser is installed on the host. Keep `@playwright/test` and the image
version matched. This image includes Chromium 159 and Firefox 159; pin its
verified digest as well as its tag. From the repository root, after building:

```sh
podman run --rm --pull=never --network=none --userns=keep-id --shm-size=512m \
  --cpus=1 --memory=2g --pids-limit=256 \
  -v "$PWD:/work:rw" -w /work/bananabrowse-mcp \
  mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5 \
  node node_modules/@playwright/test/cli.js test \
  --workers=1 --config ../bananabrowse-extension/playwright.config.cjs
```

## Firefox extension qualification

The bundled Firefox can pass the page-helper/DOM suites, but not the full
`firefox-app.spec.cjs` restart step: its `playwright.cfg` forces
`browser.startup.page=0` and `browser.sessionstore.resume_from_crash=false`, so
the restarted browser never restores the session group. Qualify the extension
suite with a Mozilla Firefox 153+ release whose `SHA256SUMS` signature you have
verified, mounted read-only:

```sh
podman run ... -v /path/to/firefox:/opt/firefox:ro \
  -e BANANABROWSE_FIREFOX_BINARY=/opt/firefox/firefox ... (same command as above)
```

Page-helper/DOM tests alone do not satisfy this gate. Record the image digest,
the browser version and how it was verified in the release evidence.

Firefox **153+ remains required** because `userScripts.execute` was introduced
in 153 (tab groups alone need 139). The suite checks the running browser's
version and the real native scripting API before performing actions. The old
1.58.2 image's Firefox 146 cannot meet this gate.

Use only a dedicated test checkout and disposable profiles. Network-none
containers keep the TLS fixture service and test pages on their own loopback;
never mount live browser profiles, credentials or application state.

What they cover, against the real service over TLS with a real MCP client:

- `app-window.spec.cjs` (Chromium): install opens the app window; setup by
  clicking the real UI; pairing code and MCP elicitation; session purpose,
  URLs and cleanup choice reviewed through MCP before a colored group opens
  in the background; the shared page-action fixtures;
  `create_tab`; a user-added tab coming into scope; progress feed; handoff with
  a flashing group, badge and MCP completion; close confirmation (`beforeunload`), graceful
  disconnect, debugger and protection rules removed; reopen with automatic
  reattach and the same tab IDs; second window refused; ungrouping ending the
  session; decline; default-checked completion consent, opt-out, preserving
  user-added tabs, and one-time stale collapse. A second test simulates a new
  browser run (headless Chromium does not restore groups across real
  restarts): group IDs change, the window asks to reconnect, and tab IDs survive.
- `firefox-app.spec.cjs` (Firefox 153+ over native RDP): the same flow driven
  through the window's controller (RDP evaluation is not a user gesture), plus
  `USER_SCRIPT`, protected-origin blocking, per-tab session values, close and
  reopen, and a **full browser restart** that reattaches the same session and
  tab IDs.
- `page-actions.spec.cjs`, `readiness-editing.spec.cjs`: page helper behavior
  in both engines.
- `query-all.spec.cjs`: structured extraction in both engines, including scoped
  open shadow roots, form-control values, duplicate/ambiguous fields, URL handling, Unicode limits, field errors and
  preservation of focus, scrolling and snapshot refs. The app-window fixtures
  also exercise `query_all` through the real MCP service and extension.

Permission prompts are pre-granted in disposable profiles (Chrome manifest
`host_permissions`, Firefox's permission store). Physical permission dialogs,
OS notification visibility and real Chrome session restore remain manual
acceptance checks.
