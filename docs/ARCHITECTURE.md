# BananaBrowse architecture

Status: implemented in BananaBrowse 1.0.0-beta.8 (wire v6, DB schema 6),
2026-11-18; the design dates from DomAgent 6.0, 2026-10-14. Clean break from v5: no DB migration, browsers
re-register and agents re-pair.

## 1. Goals

- Replace the v5 consent state machine (Start/Continue/Pause/Resume/Ready/Starting)
  with native browser gestures: the extension window is the on/off switch, a tab
  group is a session, tab membership is tab-level consent.
- No sidebar or toolbar popup. The extension UI is a single app-like window.
- No user accounts. The server knows agents (operator-configured or OAuth-authorized) and browsers
  (self-registered extension instances), and the pairings between them.

## 2. Components

| Component | Role |
| --- | --- |
| BananaBrowse server | MCP endpoint per agent, browser registration/token endpoint, WSS hub, SQLite store |
| Extension window | Single-instance popup window. Owns the WebSocket, controller, tab/group reconciliation and all UI |
| Extension background | Thin: toolbar click, tab context menu, notification click, optional open-at-startup. Focuses/opens the window |
| Agent | MCP client authenticated by API key at `/mcp/<agent-id>` or OAuth access token at `/mcp` |

The extension only works while its window is open. Everything that drives tabs
runs in the window document, so closing the window ends the connection by
construction and Chrome service-worker lifetime is irrelevant.

## 3. Identity and trust

**Agents** are configured in `.env`, one variable per agent:

```sh
BANANABROWSE_AGENT_ATLAS="Atlas|https://atlas.example|sha256:<hex of API key>"
```

The agent ID (`atlas`, `[a-z0-9-]{1,32}`) is operator-chosen, human-readable,
and appears in the MCP path. Only key hashes are stored;
`admin.js agent-key <id> "<Name>" [homepage]` generates a key and prints the env
line. Removing an agent from `.env` revokes
its pairings and sessions.

With `BANANABROWSE_OAUTH_ENABLED=true`, public clients authenticate at `/mcp`
using authorization-code OAuth with PKCE S256. A client's `client_id` is the
HTTPS URL of its client ID metadata document (CIMD); the server fetches it from
public addresses only and accepts only the redirect URIs it lists. The
authorization page requires an extension pairing code and local approval before
issuing a code. The approval shows the metadata host as the client's website,
its self-reported name and where access will be returned. Discovery, endpoints
and token lifetimes are documented in the
[service guide](../bananabrowse-mcp/README.md#oauth-with-client-id-metadata-documents).

A client ID is not an agent identity. First authorization creates an
`oauth-<random>` identity; reauthorization of that client through an already-paired
browser reuses its identity after approval. Independent users of the same
client have separate identities. Each identity can pair multiple browsers
via `pair_browser`; tokens cover that identity's pairings, not one browser.
Removing one pairing preserves its other browsers; removing the last revokes
the identity and its codes, grants and tokens. Cached client metadata,
identities and hashed credentials persist in additive schema-6 tables. API keys
are never issued to OAuth identities.

**Browsers** self-register. Anyone who can reach the server can register a
browser (rate-limited); a registered browser has no authority until paired.
Unpaired registrations expire after 24 hours offline; paired browsers after 30
days offline, together with their pairings and sessions.

1. The user enters the server domain. The extension checks `/.well-known/bananabrowse` and
   requests host permission for that origin only.
2. The extension generates a nonextractable P-256 key in IndexedDB and registers
   `{name, public_key}` with a key proof. The server returns `browser_id` and a
   long-lived refresh token.
3. The refresh token is rotating, revocable and sender-constrained. Each refresh
   is signed by the device key over a server nonce, so a stolen token alone is
   useless. Reuse of a rotated token revokes the browser.
4. Short-lived access tokens (10 min) authenticate the WebSocket. Browsers
   cannot set WebSocket headers, so the token travels in the first `hello` frame.
   Tokens are checked at connect; revocation closes live sockets.

One server per extension install. Changing the server domain wipes the identity
("Forget this browser" revokes it server-side first).

**Pairing (agent ↔ browser)** keeps today's direction:

1. In the window, the user clicks **Pair an agent**. The extension shows an
   8-character code (`K7MP-4QTX`, 40 bits, 5-minute expiry, single use).
2. The user gives the code to their agent, which calls `pair_browser({code})`.
3. The window shows the agent name and homepage (operator-configured for API-key
   agents; for OAuth clients, the metadata host with a self-reported name):
   "Atlas (atlas.example) wants to use Bob's Firefox on Mac". **Approve** /
   **Decline**.
4. The pairing persists until revoked in the window (Settings → Paired agents)
   or by the operator CLI.

The code is only an invitation. For `pair_browser`, an MCP form acceptance is
the trust decision; the MCP client is responsible for showing it to the correct
person. OAuth bootstrap still uses the local approval because no authorized MCP
connection exists yet. Codes
are stored as keyed hashes, never logged, and guessing is rate-limited per agent.

## 4. Data model

IDs are short, prefixed, never reused, server-global base-36 counters: `b7`
(browser), `s12` (session), `g12` (tab group), `t41` (tab). Agents use their
configured or server-generated OAuth ID. IDs are not authority: every lookup is scoped to the calling
agent's pairings and session/tab operations additionally require a private
task capability. Unknown/foreign IDs and incorrect capabilities return the same
`NOT_FOUND`.

| Entity | Fields | Notes |
| --- | --- | --- |
| `agent` | `id`, `name`, `url?` | From `.env` |
| `browser` | `id`, `name`, `public_key`, `last_seen` | `name` is user-editable in the window |
| `pairing` | `agent_id`, `browser_id`, `created_at` | Persistent until revoked |
| `agent_session` | `id`, `agent_id`, `browser_id`, `tab_group_id`, `purpose`, `expires_at` | 1:1 with a tab group |
| `tab_group` | `server_id`, `client_id`, `browser_id`, `agent_session_id`, `title` | `client_id` is browser-side only |
| `tab` | `id`, `tab_group_id`, `url`, `title` | Live metadata, not history |
| `session_request` | `agent_id`, `browser_id`, `request_hash`, `fingerprint`, `session_id?`, `access_hash`, `expires_at` | Additive schema-6 table; private task ownership and retry recovery |

**One group per task.** Tasks sharing an agent identity do not share session
authority. Each task generates and retains a fresh random UUID `request_key`.
Approval atomically commits the session and its recovery record; the response
includes a private `session_token`, derived with a persisted server HMAC key.
Only hashes of task credentials are stored. Every session/tab operation checks
the token against the target session before dispatch. Tokens and request keys
never appear in session listings or browser messages.

Retrying the same key and original browser/purpose/URLs/title recovers the same
session and token, including offline or after restart. Concurrent duplicates
return `SESSION_REQUEST_PENDING`; changed arguments return
`SESSION_REQUEST_CONFLICT`. Completed sessions leave a recovery tombstone for
seven days, returning `SESSION_ENDED` rather than creating another group.
Unpairing removes the recovery records. Task boundaries are caller-declared;
sharing a token/key deliberately shares access, and browser administration and
artifacts remain agent-scoped.

Legacy sessions without capabilities remain visible but are not claimable.
Lost task credentials have no metadata-based reclaim path: the user ends the
orphaned group and approves a new session.

The server stores no activity history. The activity feed lives in extension local
storage, capped at about 200 entries.

**Group identity across restarts.** Neither browser can attach metadata to a
TabGroup.

- **Firefox:** the extension writes `{group client_id, tab id}` to each member
  tab with `sessions.setTabValue`. The group and its tab IDs survive a browser
  restart.
- **Chrome:** there is no equivalent and group IDs change on restart. On reopen,
  the extension matches candidate groups by title, color and tab URLs, and the
  user confirms each match in the window. Confirmed tabs keep their IDs.
  Unconfirmed groups are reported dead.

## 5. Lifecycle

Session states (server): `requested → attached ⇄ detached → deleted`. Tab
execution: `idle | running | waiting_for_human`. That is the whole state machine.

| User or agent action | Effect |
| --- | --- |
| User opens the window (toolbar, or at startup if enabled) | Connect. The extension reports all known groups; live ones reattach immediately (opening the window is consent). Sessions whose group is gone are deleted |
| User closes the window | Generic browser "Leave site?" confirmation, then `bye` and close 1000. Sessions become `detached` and agent calls fail `BROWSER_OFFLINE` |
| Minimize or unfocus the window | No effect |
| Agent `request_session` with a new task key | Fails immediately if the browser is offline. Otherwise: MCP elicitation form with purpose, starting URLs and cleanup choice |
| Agent retries `request_session` with the same key and original arguments | Recovers the committed session/token without creating another group, even offline |
| User approves | Group created in the last-focused normal window without stealing focus; tabs open in the background, are protected, then navigate. Completion cleanup is checked by default, chosen only by the user and persisted locally |
| User declines, cancels or ignores the request | `ACTION_DECLINED`, `ACTION_CANCELLED` or `COMMAND_EXPIRED`; no authority is granted |
| A tab joins the group (user drag, context menu **Add to <group>**, or a website opening it from a grouped tab) | Tab granted with a fresh `t` ID |
| Tab dragged out or closed | Grant revoked; unstarted work cancelled |
| User ungroups or closes the group | Session ends and is deleted |
| User renames the group | Title synced; agent sees it |
| Agent `end_session` with this task's token | Honors recorded completion consent, closes eligible session-created tabs, then ungroups the rest. Explicit `close_tabs: false` preserves all tabs |
| One hour without meaningful agent activity | Marks an otherwise idle session Stale and collapses its group once; never ends the session or closes tabs |

**Completion consent.** Only explicit task completion can use this consent;
generic `session.end` messages (expiry, revocation, offline completion) never
close tabs. Extension 0.9.0.4+ supports the acknowledged `end_session` command;
older extensions retain ungroup-only behavior. Explicit `close_tabs: true`
continues to require fresh approval. Automatic completion cleanup only closes
tracked tabs created by session approval or `create_tab`, still in the group
and not pinned. Provenance is stored locally and in Firefox per-tab values.
Chrome URL-only reattachment restores access but not close authority, so restored
tabs are preserved after a browser restart. Missing consent/provenance fails safe.

**Staleness.** Command acceptance/completion and progress reset the persisted
activity clock; heartbeats and inventory sync do not. Queued/running work,
creation, help and close approvals defer staleness. Collapse waits if the group
contains the active tab of a focused window. One collapse is allowed per idle
period, so manually reopening a stale group is respected.

**Retention.** `expires_at = last report + 7 days`. Every sync where the
extension reports the group alive extends it. If the group vanished while
disconnected, the next sync deletes the session. Expired sessions are deleted.

**Group membership is the boundary.** Every tab in the group is in scope,
however it got there: user drag, context menu, agent `create_tab`, or a website
opening a popup or new tab from a grouped tab. On reattach, all tabs currently
in the group are granted; tabs the extension doesn't recognise get fresh `t` IDs.
To take a tab out of scope, the user moves it out of the group.

## 6. Window UI

The window is a single-instance `type: "popup"` window with remembered size and
position. The toolbar button focuses it. It uses system fonts and colors, light
and dark themes, and is sparse.

A healthy connection is silent: there is no header. The window title is
`BananaBrowse`, `BananaBrowse (n)` when n items are waiting, or `BananaBrowse: offline`.

- **Connection strip:** only when not connected. "Connecting…" on first start;
  otherwise an amber strip, "Offline: can't reach <server>. Agents can't reach
  this browser.", with Retry.
- **Requests:** OAuth bootstrap pairing and ambiguous browser-restart matching
  retain local controls. Agent-triggered pairing, sessions and explicit tab
  closures are approved through MCP elicitation, not duplicate window buttons.
  Handoffs show the tab and instructions here, with completion in the client's
  elicitation form. OS website permissions remain browser-local.
- **Agents:** one flat list, one row per paired agent with a status of
  **Needs you**, **Working**, **n sessions** or **Idle**. Attached sessions and
  their tabs nest under the agent; clicking a tab focuses it. The heading has
  "+ Pair" and the Settings gear. With no agents, a "Pair your first agent"
  card replaces the list.
- **Activity:** feed of `report_progress` messages and tool-call descriptions.
  The agent name is shown only when more than one agent is paired.
- **Settings:** this browser's name (rename), server, agents with Unpair and
  "+ Pair an agent", open at browser startup (off by default), Firefox page
  scripts, Forget this browser.

**Attention.** Each agent gets a stable group color, hashed from its ID over the
browser palette excluding grey. While a human action is pending in a group, the
group alternates between its color and grey, the toolbar badge shows the pending
count, and one system notification is shown. Clicking the notification focuses the
window and the target tab. Clicking or dismissing never means Done. Firefox
notifications have no buttons, so all decisions happen in the window.

## 7. MCP surface (`/mcp/<agent-id>` with API keys, `/mcp` with OAuth)

29 tools: the 13 below plus the 16 page operations.

| Tool | Contract |
| --- | --- |
| `pair_browser({code, timeout_seconds?})` | Bounded wait for local Approve; returns `browser_id`, `name` |
| `list_browsers()` | Paired browsers: `browser_id`, `name`, `online`, self-reported `browser_info`, `last_seen`, `paired_at`. Pairing renames a browser to `name (n)` when another of the agent's browsers has the same name |
| `unpair_browser({browser_id})` | Remove the caller's own pairing (ends its sessions there); `NOT_FOUND` for unknown or foreign IDs |
| `request_session({browser_id, request_key, purpose, urls?, title?, timeout_seconds?})` | New keys need an online browser and Approve/Decline (default 300 s, max 600 s); returns `session_token`, session metadata and tabs. Same-key retries recover without another group |
| `list_sessions()` | Agent-wide metadata: `session_id`, `browser_id`, `tab_group_id`, `title`, `purpose`, `state` (`attached`/`detached`), `expires_at`; never credentials |
| `end_session({session_id, session_token, close_tabs?, description?, timeout_seconds?})` | Omit `close_tabs` to honor user-selected completion cleanup (extension 0.9.0.4+, attached session); `false` keeps tabs. `true` (with `description`) asks the user to approve closing all tracked tabs and waits. Declined: `ACTION_DECLINED`, session continues. Older/offline extensions preserve tabs on ordinary completion |
| `list_tabs({session_id, session_token})` / `create_tab({session_id, session_token, url?, description})` | Grouped tabs only; 8-tab cap |
| `close_tab({tab_id, session_token, description, timeout_seconds?})` | Ask the user to close one session tab and wait (extension 6.1.3+); declined: `ACTION_DECLINED`. After closing, queued commands on it fail with `TAB_NOT_IN_SESSION`; closing the last tab ends the session (`session_ended: true`) |
| `report_progress({session_id, session_token, message})` | Activity feed line; ≤500 characters |
| `request_handoff({tab_id, session_token, instructions, timeout_seconds?})` | Notification + flashing group + Done/Cancel; blocks only that tab |
| `list_artifacts()` | Caller's unexpired artifacts (metadata only) |
| `read_artifact({artifact_id, offset?, max_bytes?})` | Byte range (default 16 KiB, max 48 KiB); UTF-8 text never split mid-character, binary as base64; `next_offset`/`eof` |
| Page operations | `tab_id`, `session_token` and a brief nonblank `description` (up to 500 characters) shown in the feed; includes read-only `query_all` and `find_elements` |
| `fill_form({tab_id, session_token, fields, observe?, description})` | Service composition of up to 20 sequential authorized `type_text` calls and an optional final snapshot; validates all fields first, stops on error, never retries/rolls back/submits |

Discovery returns document-bound refs for legacy controls as well as native
ones. Inspection and ambiguous actions expose up to five explicit candidates;
only snapshots replace existing refs. Reads and verification include current
field values (page data is not redacted); known formatting uses an explicit expected value rather than a
normalization guess. New capabilities require numeric extension 0.9.0.5. See
[the form-tool contract](../bananabrowse-mcp/README.md#discovery-and-form-tools).

`query_all` is a capability-advertised structured read, not script evaluation.
It selects rendered rows and single-valued text/allowlisted-attribute fields,
including open shadow roots within each row; text fields on form controls
read their value. It preserves snapshot refs, never focuses/scrolls, and does
not traverse iframes or closed shadow roots. Missing fields, and fields whose
several matches disagree, are null with row/field issues; matches with
identical data resolve to that value. Limits are 20 fields, 100 rows and the existing text/output budgets.
Inline compaction retains complete rows and explicit counts/truncation; artifact
delivery stores the JSON extraction result without inline trimming. See the
[full extraction contract](../bananabrowse-mcp/README.md#structured-extraction).

### Artifacts (6.1)

`evaluate_script` or `query_all` with `return_as: "artifact"` stores the result on the
service instead of returning it. Strings are stored as UTF-8 (or decoded with
`artifact_encoding: "base64"`); other values as JSON. The tool returns only a
handle (`artifact_id`, `name`, `mime`, `bytes`, `sha256`, `expires_at`,
`download_url`), a JSON `shape` summary and a 600-byte text preview, so bulk
data never passes through the model. Limits: 8 MiB − 64 KiB per artifact (the
browser message cap is 8 MiB), 24 h TTL, 64 MiB / 100 artifacts per agent with
oldest-first eviction. Artifacts are files under `BANANABROWSE_ARTIFACTS_DIR`
(default `<dir of BANANABROWSE_DB>/artifacts`, 0700/0600; in memory for `:memory:`)
and survive restarts; artifacts of agents removed from the config are pruned.
Requires extension 6.1.0+; older extensions get `CAPABILITY_UNAVAILABLE` with
`required_extension_version` before dispatch.

`GET|HEAD|DELETE /mcp/<agent-id>?artifact=<artifact_id>` uses the same bearer
key as MCP; OAuth identities use `/mcp?artifact=<artifact_id>` and their access
token instead. The artifact rides on the exact MCP path so credential proxies that
match the path exactly (OneCLI ignores the query string) cover it too. A foreign
or expired ID is `404`. Downloads carry `Content-Disposition: attachment`,
`X-Content-SHA256` and an `ETag`; the service's CSP/`nosniff`/`no-store` headers
apply. Any other query string is rejected.

### Agent-facing errors (6.1)

Error results carry the code, a one-line `hint`, compact `diagnostics` (name,
message ≤500 characters, layer, phase, execution world; never stacks, causes or
native objects) and code-specific details, projected through a whitelist
(`errorDetails`):

- `ELEMENT_STALE`/`TARGET_STALE`: `stale_reason` (`document_changed`,
  `ref_from_other_document`, `ref_superseded`, `element_detached`) with
  `snapshot_document`/`current_document`.
- `RESULT_TOO_LARGE`/`INVALID_RESULT`: `actual_bytes`, `limit_bytes`.
- `SCRIPT_SYNTAX_ERROR`/`SCRIPT_RUNTIME_ERROR`: 1-based `line`, `column` (syntax
  only) and the offending source line as `snippet`.
- `INVALID_ARGUMENTS`: one `unexpected_field` entry per unknown key with
  `allowed` and `did_you_mean`.

Scripts that only parse with top-level `await`/`return` run inside an async
function; the final expression statement is the result. Line numbers are
preserved. Refs keep increasing across documents in a tab, so a ref from an
earlier document is reported stale rather than resolving to a different
element. Snapshots list interactive rows first (then restore document order),
skip decorative SVG/`presentation`/`aria-hidden` content and include absolute
`href` for http(s) links.

Errors: `NOT_FOUND` (unknown or foreign IDs), `BROWSER_OFFLINE`,
`SESSION_DETACHED` (Chrome reattach pending), `SESSION_ENDED`,
`TAB_NOT_IN_SESSION`, `ACTION_DECLINED`, `PAIRING_UNAVAILABLE`, plus the v5
page errors (`DOCUMENT_NOT_CONTROLLABLE`, `OUTCOME_UNKNOWN`, ...).

`BROWSER_OFFLINE` describes connection availability, not a proven window-close
decision. `list_browsers.online` is a point-in-time observation and cannot
guarantee the next call succeeds. Agents request a fresh group per task and retry
uncertain requests using the same private `request_key` and original arguments;
`list_sessions` never grants access to other tasks' groups.
`inspect_element` is already a no-focus, no-scroll selector/readiness probe,
including missing and ambiguous matches. Action receipts do not assert that
the application achieved the agent's intended outcome.

## 8. Browser wire protocol (v6, JSON over WSS)

The server sends a `ping` every 30 s and marks the browser offline, closing
the socket, after 90 s without a `pong`. The extension replies from its message
handler, not a timer, so timer throttling in a minimized window can't cause
false drops. It reconnects after 90 s without a `ping`. A graceful `bye` takes
effect immediately; only abrupt loss (sleep, network drop) waits for the
timeout. Proxy idle timeouts must exceed 30 s. The connection is authenticated
once by its access token and key proof; v5 per-message snapshot signatures are
dropped.

| Direction | Messages |
| --- | --- |
| Extension → server | `hello`, `proof`, `pong`, `sync`, `pairing.code`, `pairing.cancel`, `pairing.decision`, `pairing.revoke`, `session.decision`, `command.ready`, `result`, `browser.rename`, `browser.forget`, `bye` |
| Server → extension | `challenge`, `welcome`, `ping`, `sync.ack`, `agents`, `browser`, `pairing.code.ok`, `pairing.proposal`, `session.request`, `session.request.cancel`, `session.created`, `session.end`, `progress`, `command`, `command.execute`, `command.cancel`, `revoked`, `error` |

`sync` is the full inventory: one entry per group keyed by its `client_id`,
with state `attached` or `unconfirmed` and its tabs (`id` when known, the
browser tab ID as `key`, title, URL, page state, capabilities). `sync.ack`
returns new tab ID assignments and any `client_id`s the server doesn't know,
which the extension ungroups. A group approved but not yet committed carries its
`request_id`, so the server doesn't treat it as unknown. Tab ID assignment is
idempotent per browser tab, so a sync that races ahead of its acknowledgement
can't renumber tabs. Sessions missing from an inventory are deleted.

The entire inventory is validated before reconciliation changes any live state
or persisted metadata, including tabs in unknown, pending and unconfirmed
groups. Group IDs, tab keys and supplied tab IDs must not repeat across the
inventory. Invalid data returns `INVALID_MESSAGE` without partially applying
earlier groups. An attached group is reported as a usable attached session only
after its first successful sync, matching dispatch readiness.

The server is upgraded before extensions. Capability names must be supported
by the server; unknown names remain invalid. There is no negotiation or fallback
for a newer extension talking to an older server. Older extensions can continue
advertising their supported subset to a newer server.

Messages are capped at 8 MiB (6.1; 4 MiB before), results at 8 MiB − 4 KiB.

Commands keep v5's ready/execute handshake (handoffs are "ready" when the
user clicks Done), cancellation, and no-replay-after-uncertainty rules.

## 9. Retained safety rules

These carry over from v5, with one deliberate change: website-created tabs that
inherit group membership are no longer excluded (see section 5).

- Protected origins are enforced, now configured explicitly with
  `BANANABROWSE_PROTECTED_ORIGINS` (replacing the v5 `BANANABROWSE_OIDC_ISSUER` carry-over).
- Navigation-only handling for refused or browser-owned documents.
- 8 tabs and 2 concurrent executions per session; one command per tab.
- DOM-only input, script worlds, output caps, and redacted diagnostics.
- No focus stealing except on the user's click.
- Tabs are never closed automatically. Only the extension closes tabs, and only
  after the user approves a close request in the window; the service has no
  message that closes tabs (`session.end` only ungroups). Starting tabs of a
  declined or abandoned request are blank and are the only exception.

## 10. Extension point: network approval (not built)

A per-session policy hook `onRequest({session_id, tab_id, method, url, type}) →
allow | deny | ask`, default `allow`.

- **Observation:** `webNavigation` events on both browsers.
- **Blocking:** Firefox `webRequest` only. Chrome MV3 allows blocking only for
  policy-installed extensions, so Chrome would need the debugger `Fetch` domain
  (it shows the "being debugged" bar).

`ask` would reuse the handoff request card.

## 11. Removed from v5

- Sidebar, toolbar popup and the Start/Continue/Pause/Resume state machine.
- Per-window workspaces and the task-group selector.
- Viewport frame and the Diagnostics page.
- Operator dashboard and `BANANABROWSE_OPERATOR_SECRET`.
- DB-provisioned clients, tenants and namespaces.
- Saved connections (multiple servers per install).
- `adopt_browser` and `wait_for_workspace`, replaced by `pair_browser` and
  `request_session`.
- Signed workspace snapshots.

## 12. Platform limits accepted

- Firefox restores session tabs lazily and never re-submits a POST. A
  reattached tab can therefore come back as a navigation-only `about:blank`
  with the same `tab_id`; the agent navigates it again.

- The popup window keeps a minimal title bar showing the extension, and cannot
  be always-on-top.
- The close confirmation is the browser's generic dialog, shown only after the
  user has interacted with the window. Quitting the browser may skip it; the
  server then sees a dropped socket and the session detaches the same way.
- Notification delivery cannot prove the user saw it (OS do-not-disturb).
- Firefox requires 139+ for tab groups and 153+ for `userScripts.execute`, which
  the script tools call. The extension's minimum remains 153. Release tests may
  use the pinned compatible Playwright image's bundled Firefox when the full
  native-RDP extension and restart suite passes; record its patched identity.
