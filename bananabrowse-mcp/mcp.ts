import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ElicitResultSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import {
  HUMAN_WAIT_MS,
  OPERATIONS,
  OPERATION_SCHEMAS,
  TAB_ID_SCHEMA,
  HANDOFF_SCHEMA,
  DESCRIPTION_SCHEMA,
  BROWSER_ID_SCHEMA,
  SESSION_ID_SCHEMA,
  SESSION_TAB_LIMIT,
  schemaArgumentErrors,
  operationArgumentErrors,
  waitErrorDetails,
  inspectionErrorDetails,
  errorDetails,
  ARTIFACT_TEXT_MIME,
  DEFAULT_ARTIFACT_READ_BYTES,
  MAX_ARTIFACT_READ_BYTES,
  MAX_ARTIFACT_BYTES,
  type ArgumentError,
  type CodedError,
  type OperationSpec,
  type Wire,
} from '../shared/protocol.js';
import { agentDiagnostics } from '../shared/diagnostics.js';
import {
  Fault,
  requireValue,
  requireArguments,
  validationDetails,
  dispatchDetails,
  failureCode,
  audit,
} from './errors.js';
import { compactResult, queryResult, textResult } from '../shared/results.js';
import { SERVICE_VERSION } from './version.js';
import type { Hub } from './hub.js';
import type { Agent } from './config.js';
import type { ArtifactMeta } from './artifacts.js';
import type { Elicit } from './elicitation.js';

export interface Tool {
  name: string;
  description: string;
  inputSchema: Wire;
  _meta?: { relatedTools?: string[] };
}
const RELATED: Record<string, string[]> = {
  fill_form: ['inspect_form', 'select_option', 'set_checked'],
  inspect_form: ['fill_form', 'find_elements', 'select_option', 'set_checked', 'click'],
  type_text: ['select_option', 'set_checked', 'inspect_form'],
  select_option: ['inspect_form', 'type_text', 'set_checked'],
  set_checked: ['inspect_form', 'type_text', 'select_option'],
  find_elements: ['inspect_form', 'click'],
  get_page_snapshot: ['inspect_form', 'find_elements'],
};
const FILL_OPERATIONS: Record<string, string> = {
  text: 'type_text',
  select: 'select_option',
  checkbox: 'set_checked',
  radio: 'set_checked',
};

const NOTES: Record<string, string> = {
  get_page_snapshot:
    'Preferred first read. Compact DOM summary prioritizing form/main controls over navigation. 4000 text characters, 50 elements and 16 KiB by default. Narrow with selector; check truncation. Form controls include their current value (first 1000 characters). Native validity is not application acceptance; use inspect_form for constraints, application errors, options and combobox suggestions. Refs last until a new snapshot or document; discovery and inspection add refs.',
  inspect_form:
    'Read-only form inspection, optionally scoped by selector or ref/document. Reports required/type/format constraints, native_validity separately from aria_invalid and associated visible validation_messages, select options by index and linked combobox suggestions with clickable refs. Never returns field values or proves site acceptance. Use select_option with index for native selects, set_checked for checkbox/radio, type_text for text; click a suggestion ref to commit autocomplete choices. Adds refs without invalidating them. Needs extension 0.9.0.6.',
  find_elements:
    'Find actionable targets by exact visible text, accessible form label, role or standard CSS. Works for nonsemantic divs too. Optional within:{ref,document} scopes to a container and open shadow roots (extension 0.9.0.6). Returns document-bound refs and safe state, never values. Hidden matches require include_hidden:true. Adds refs without invalidating existing ones. Use inspect_form to discover combobox suggestions, then click their refs.',
  get_text:
    'Read a focused selector/ref. Inputs, textareas, selects and editable regions return their current value as text (text_source:"value") plus validation state. Default 4000 characters/16 KiB. timeout_ms:0 is immediate; positive waits return WAIT_TIMEOUT with last_error.',
  get_interactive_elements:
    'Prefer snapshots for actionable refs. Geometry is viewport-relative. Hidden inputs are excluded. Explicit truncation.',
  query_all:
    'Read structured rows using known CSS selectors, without scripting, focus, scrolling or mutations. Fields select a single rendered descendant per row (or :scope for the row), including open shadow roots; no iframes/closed roots. Text fields on form controls read their current value. Missing fields are null with field_issues. Several field matches with identical data resolve to that value; differing matches make the field null with field_issues reason "ambiguous" and matches, while other fields and rows are still returned. Narrow such field selectors (e.g. a child of the row). No matching rows: ELEMENT_NOT_FOUND, or WAIT_TIMEOUT after a positive timeout_ms (default 0). max_text_chars applies per text field. Returns matched_count, returned_count and explicit row/text truncation. Inline budgets retain complete rows; use return_as:"artifact" for bulk extraction. Check tab capabilities; older extensions may not support query_all.',
  click:
    'Exactly one selector match or a snapshot ref/document. DOM input, not native mouse events. clicked:true confirms dispatch, not the intended application outcome: inspect the resulting page. Take a new snapshot before the next ref-based action. For links, navigating to the snapshot href is often more reliable.',
  inspect_element:
    'Immediate read-only selector/ref probe. Returns readiness, an actionable ref and safe form state; ambiguous selectors return up to five candidates with refs, including hidden matches. Hidden radios/checkboxes report an associated activation label ref. No focus, scrolling or mutation. Hard cap 4 KiB. Use find_elements for exact text/label lookup rather than repeated guesses.',
  get_screenshot:
    "Check this tab's capabilities from list_tabs first. Available on Chrome; Firefox requires tabs.captureTab, which some environments lack. CAPABILITY_UNAVAILABLE has no automatic screenshot fallback; use a DOM snapshot instead.",
  type_text:
    'Replace an editable value; dispatch DOM input/change, not native keystrokes. Verifies exact equality after reconciliation and reports the resulting value plus value_present/value_matches/value_changed/valid. For known site formatting supply expected_value explicitly. A mismatch remains uncertain: inspect, never blindly retry. Use fill_form to fill multiple fields sequentially without submitting.',
  set_checked: 'Set a native checkbox/radio through the input or its exact associated visible label.',
  select_option:
    'Select a native select option by value, or index from inspect_form (index needs extension 0.9.0.6). Not a text edit: use type_text for textboxes, set_checked for checkbox/radio, or inspect_form then click for custom combobox suggestions.',
  press_key: 'DOM keydown/keyup only. Browser default actions/shortcuts are not synthesized.',
  navigate:
    'Navigate the tab to ordinary HTTP(S), including from blank/browser-owned documents. Protected destinations are blocked. navigation_started is not proof of loaded content.',
  wait_for_page:
    'Wait for this tab to settle; optionally require a visible content_selector match. Never replays navigation or POST.',
  evaluate_script:
    'For data absent from snapshots. The final expression statement is the result; top-level await/return work. MAIN (default) sees page globals; USER_SCRIPT requires native support. Page CSP may refuse. Inline results: default 16 KiB, hard 64 KiB. For bulk data use return_as:"artifact": the full result (up to ~8 MiB) is stored on the service and you get a handle with sha256 and download_url; fetch it with the same Authorization header used for MCP, or page through it with read_artifact.',
};
const description = {
  type: 'string',
  minLength: 1,
  maxLength: 500,
  description: 'Brief meaningful action description shown in the activity feed. 1–500 Unicode code points; no secrets.',
};
const humanWait = { type: 'integer', minimum: 1, maximum: HUMAN_WAIT_MS / 1000, default: 300 };
const schema = (properties: Wire, required: string[] = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const urlField = { type: 'string', minLength: 1, maxLength: 2048 };
const session = { ...SESSION_ID_SCHEMA, description: 'Session ID from request_session or list_sessions.' };
const sessionToken = {
  type: 'string',
  pattern: '^[A-Za-z0-9_-]{43}(?![\\s\\S])',
  description:
    'Private session_token returned by request_session for this task. Required for every session/tab operation; never obtain one from another task.',
};
const sessionTarget = { session_id: session, session_token: sessionToken };
const tabTarget = { tab_id: TAB_ID_SCHEMA, session_token: sessionToken };
function requiresElicitation(name: string, args: Wire): boolean {
  return (
    ['pair_browser', 'request_session', 'request_handoff', 'close_tab'].includes(name) ||
    (name === 'end_session' && args.close_tabs === true)
  );
}
export const tools: Tool[] = [
  {
    name: 'pair_browser',
    description:
      'Pair this agent with a browser using the 8-character code the user reads from their BananaBrowse window (for example K7MP-4QTX). The user accepts, declines or cancels an MCP elicitation form in their client. Requires client form elicitation and extension 0.9.0.7+. Codes expire after five minutes and are single use. Returns the browser_id.',
    inputSchema: schema({ code: { type: 'string', minLength: 8, maxLength: 16 }, timeout_seconds: humanWait }, [
      'code',
    ]),
  },
  {
    name: 'list_browsers',
    description:
      'Browsers paired with this agent: browser_id, user-chosen name, live connection availability (online), last_seen and paired_at. online is a point-in-time observation, not a reservation; a connection may drop before the next call. Offline can mean a closed window or a connection problem. A long-offline browser with the same name as a newer one is usually a reinstalled extension; remove it with unpair_browser. Browsers offline for 30 days are removed automatically.',
    inputSchema: schema({}),
  },
  {
    name: 'unpair_browser',
    description:
      'Remove your own pairing with a browser, for example a stale one left behind by a reinstalled extension. Ends your sessions on it; other agents and the browser itself are unaffected. Pair again with pair_browser.',
    inputSchema: schema({ browser_id: BROWSER_ID_SCHEMA }),
  },
  {
    name: 'request_session',
    description: `Create one browser session (a native tab group) per task; this does not reuse another task's session. Generate a fresh random UUID request_key for each new task and retain it privately. Retry an uncertain request with the SAME request_key and unchanged browser_id, purpose, urls and title to recover the session and its private session_token without another approval or duplicate group. Never reuse a key for a new task. The user approves your purpose, starting URLs and completion-cleanup choice through an MCP elicitation form. Requires client form elicitation, extension 0.9.0.7+ and website permission enabled in extension Settings. New requests fail with BROWSER_OFFLINE without a live connection; committed sessions can be recovered offline. Up to ${SESSION_TAB_LIMIT} starting URLs (default: one blank tab). Returns session_token, session metadata and tabs.`,
    inputSchema: schema(
      {
        browser_id: BROWSER_ID_SCHEMA,
        request_key: {
          type: 'string',
          pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\\s\\S])',
          description:
            'Fresh random lowercase UUID generated once per task. Keep private with the original request arguments; reuse only to retry/recover that same task.',
        },
        purpose: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'Why you need the browser, shown to the user. Plain text.',
        },
        urls: { type: 'array', maxItems: SESSION_TAB_LIMIT, items: urlField },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: 'Short task-specific tab group title. Defaults to the agent name.',
        },
        timeout_seconds: humanWait,
      },
      ['browser_id', 'request_key', 'purpose'],
    ),
  },
  {
    name: 'list_sessions',
    description:
      'Session metadata for this agent, possibly belonging to other tasks. Never returns session_token or request_key and does not authorize reuse or cleanup. Only use a session whose private token this task already holds. state is attached or detached (browser window closed or reattach pending). Sessions survive up to 7 days while their tab group exists; one ends when the user closes or ungroups its tab group.',
    inputSchema: schema({}),
  },
  {
    name: 'end_session',
    description:
      "End only this task's session when its browsing work finishes, using its session_token, including before delivering your final response. With extension 0.9.0.4+, omitting close_tabs honors the user's completion-cleanup choice at session approval: eligible tabs created for this session close without another prompt; user-added, pinned or moved-out tabs stay open. close_tabs: false preserves all tabs. close_tabs: true instead asks for fresh approval to close all tracked tabs and requires description; ACTION_DECLINED leaves the session open. Older or offline extensions preserve tabs. Never use idle time or a disconnect as proof the task finished.",
    inputSchema: schema(
      {
        ...sessionTarget,
        close_tabs: { type: 'boolean' },
        description: { ...description, description: `Required with close_tabs. ${description.description}` },
        timeout_seconds: humanWait,
      },
      Object.keys(sessionTarget),
    ),
  },
  {
    name: 'list_tabs',
    description:
      'Tabs in an attached session with tab_id, title, URL, page_state, capabilities and execution_state. Every tab in the session tab group is in scope, including tabs the user drags in and tabs a site opens from a grouped tab.',
    inputSchema: schema(sessionTarget),
  },
  {
    name: 'create_tab',
    description: `Open a new background tab in the session tab group (maximum ${SESSION_TAB_LIMIT}). Never steals focus. Do not retry automatically after an uncertain result.`,
    inputSchema: schema({ ...sessionTarget, url: urlField, description }, [
      ...Object.keys(sessionTarget),
      'description',
    ]),
  },
  {
    name: 'close_tab',
    description:
      "Ask the user to close one tab in your session, for example a scratch tab you opened. An MCP elicitation form shows the tab and reason; acceptance closes it, decline or cancel preserves it. Requires client form elicitation and extension 0.9.0.7+. After closing, pending commands on it fail with TAB_NOT_IN_SESSION. Closing the session's last tab ends the session (session_ended: true).",
    inputSchema: schema({ ...tabTarget, description, timeout_seconds: humanWait }, [
      ...Object.keys(tabTarget),
      'description',
    ]),
  },
  {
    name: 'report_progress',
    description: "Post a short progress update to the user's BananaBrowse activity feed for this session.",
    inputSchema: schema({ ...sessionTarget, message: { type: 'string', minLength: 1, maxLength: 500 } }),
  },
  {
    name: 'request_handoff',
    description:
      'Ask the user to do something in a tab (log in, solve a CAPTCHA, review). Shows a system notification and flashes the group. The MCP client shows an elicitation form; the user completes the action in the real tab, then submits the form or declines/cancels. Never collect passwords or secrets in the form. Requires client form elicitation and extension 0.9.0.7+. Only this tab waits; others can keep working.',
    inputSchema: schema({ ...tabTarget, ...HANDOFF_SCHEMA.properties, timeout_seconds: humanWait }, [
      ...Object.keys(tabTarget),
      'instructions',
    ]),
  },
  {
    name: 'fill_form',
    _meta: { relatedTools: RELATED.fill_form },
    description:
      'Fill up to 20 fields sequentially. Legacy {selector,text} or {ref,document,text} remains supported (extension 0.9.0.5). Extension 0.9.0.6 adds kind:"text"|"select"|"checkbox"|"radio": text uses text/expected_value, select uses value or inspect_form option index, checkbox/radio uses checked (radio must be true). Reuses type_text/select_option/set_checked, including their normal control activation. Validates the entire argument batch before any mutation; stops at first failure without retry/rollback. fill_progress counts confirmed edits; the failing edit may have applied. Optional snapshot is observation, never site acceptance. Never submits or presses Enter. For autocomplete use inspect_form and click a linked suggestion separately.',
    inputSchema: schema(
      {
        ...tabTarget,
        fields: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              ...OPERATION_SCHEMAS.type_text.properties,
              ...OPERATION_SCHEMAS.select_option.properties,
              ...OPERATION_SCHEMAS.set_checked.properties,
              kind: { type: 'string', enum: ['text', 'select', 'checkbox', 'radio'] },
            },
            required: [],
            anyOf: OPERATION_SCHEMAS.type_text.anyOf,
            additionalProperties: false,
          },
        },
        observe: { type: 'boolean', default: true, description: 'Return a fresh snapshot after all fields succeed.' },
        description,
      },
      [...Object.keys(tabTarget), 'fields', 'description'],
    ),
  },
  {
    name: 'list_artifacts',
    description:
      'Artifacts you created with evaluate_script or query_all return_as:"artifact" that have not expired (24 hours) or been evicted (quota 64 MiB / 100 per agent, oldest first).',
    inputSchema: schema({}),
  },
  {
    name: 'read_artifact',
    description: `Read a byte range of one of your artifacts. Prefer downloading download_url with the MCP Authorization header (curl -fsS -H "Authorization: Bearer ..." URL -o file) so the data never passes through the conversation; use this only for previews or when HTTP is unavailable. Text is returned as UTF-8, binary as base64. Default ${DEFAULT_ARTIFACT_READ_BYTES / 1024} KiB, maximum ${MAX_ARTIFACT_READ_BYTES / 1024} KiB per call.`,
    inputSchema: schema(
      {
        artifact_id: { type: 'string', pattern: '^a[0-9A-Za-z_-]{22}(?![\\s\\S])' },
        offset: { type: 'integer', minimum: 0, maximum: MAX_ARTIFACT_BYTES, default: 0 },
        max_bytes: {
          type: 'integer',
          minimum: 256,
          maximum: MAX_ARTIFACT_READ_BYTES,
          default: DEFAULT_ARTIFACT_READ_BYTES,
        },
      },
      ['artifact_id'],
    ),
  },
  ...OPERATIONS.map((name) => ({
    name,
    ...(RELATED[name] ? { _meta: { relatedTools: RELATED[name] } } : {}),
    description: `${name} in a session tab. ${NOTES[name] || ''}`.trim(),
    inputSchema: {
      ...schema({ ...tabTarget, ...OPERATION_SCHEMAS[name].properties, description }, [
        ...Object.keys(tabTarget),
        'description',
        ...OPERATION_SCHEMAS[name].required,
      ]),
      ...(OPERATION_SCHEMAS[name].anyOf ? { anyOf: OPERATION_SCHEMAS[name].anyOf } : {}),
    },
  })),
];
export const INSTRUCTIONS =
  "BananaBrowse lets you work in the user's real browser inside tab groups they approve. " +
  'First use: ask the user to open the BananaBrowse window (toolbar button), click Pair an agent and tell you the code; call pair_browser. ' +
  "One group per task: list_browsers -> generate a fresh random UUID request_key -> request_session(browser_id, request_key, purpose, urls) -> the user approves -> retain the returned session_id and private session_token in this task context. Supply session_token with every session/tab operation. Never reuse another task's group or credentials, even when list_sessions shows an appropriate attached session. " +
  'After an uncertain session request, retry with the SAME request_key and unchanged browser_id, purpose, urls and title; this recovers the committed session and token, even offline, without creating another group. Keep the key and original arguments across context compaction; never reuse a key for a new task. SESSION_REQUEST_PENDING means retry the same request later; SESSION_REQUEST_CONFLICT means restore the original arguments, not change the key blindly. ' +
  'BROWSER_OFFLINE means no live connection: the window may be closed or reconnecting. Ask the user to check the window/connection or choose another browser if it stays offline. list_sessions returns metadata only, never task credentials. If both key and token are lost, ask the user to end the orphaned group and approve a new one; do not reclaim another group. ' +
  'A stale duplicate (e.g. after an extension reinstall) can be removed with unpair_browser. ' +
  'Sessions reattach automatically when the window reopens. A session ends when the user closes or ungroups its tab group. ' +
  "When finished, call end_session with only this task's session_id and session_token before your final response, including when abandoning a task after an error if the session is still available. Omit close_tabs to honor the user's session cleanup choice; do not assume completion closes every tab. Keep the session credentials across compaction until cleanup succeeds, and never retry an uncertain tab-closing outcome blindly. Never use unpair_browser for task cleanup: it revokes all this agent's sessions on that browser. " +
  'Pairing, new sessions, handoff completion and explicit tab-close consent require MCP form elicitation and extension 0.9.0.7+. The client must collect explicit user consent, never auto-accept. Decline/cancel/timeout is not approval. Enable Website access in extension Settings before opening sessions. ' +
  'Use report_progress for status, request_handoff for logins/CAPTCHAs/human review; finish the action on the website, then submit the MCP form. Never ask for passwords. ' +
  'Start with get_page_snapshot; use find_elements for exact text/label/role lookup, including custom div controls. inspect_element returns refs and readiness without focus or scrolling. Hidden radios/checkboxes can be set_checked through their bound label. ' +
  'If a snapshot shows text but no useful ref, or two selector probes do not resolve a target, stop guessing: use find_elements, then discover evaluate_script for focused read-only DOM inspection. Only use standard CSS, not Playwright text selectors. ' +
  'Use fill_form for sequential field edits and a fresh snapshot. Field presence/validity is not proof of application acceptance. Action receipts confirm dispatch, not application success: verify the resulting page. Never batch submission or automatically retry an uncertain payment. ' +
  'For structured DOM data with known selectors, use query_all; use evaluate_script for data not available through DOM extraction. ' +
  'Check list_tabs capabilities before optional operations such as get_screenshot. max_output_bytes bounds serialized output; max_text_chars is only for text-extraction tools, not evaluate_script. ' +
  'OUTCOME_UNKNOWN means a mutation may have happened: inspect before retrying. Page tools require a brief nonblank description (up to 500 characters), not prose padding. ' +
  'For bulk data use query_all or evaluate_script with return_as:"artifact" and download the artifact; never copy large results through the conversation.';

const HINTS: Record<string, string> = {
  ELICITATION_UNSUPPORTED:
    'Reconnect using an MCP client that advertises form elicitation and presents each request to the correct user. Local approval fallback is not supported.',
  PERMISSION_REQUIRED:
    'Enable Website access in BananaBrowse extension Settings, then retry the same task request_key.',
  ACTION_DECLINED: 'The user declined. Do not retry or continue the declined action without a new user request.',
  ACTION_CANCELLED: 'The user cancelled the elicitation. No approval was granted.',
  BROWSER_OFFLINE:
    'No live browser connection is available; the window may be closed or reconnecting. Retry request_session only with the same task request_key and original arguments. If it stays offline, ask the user to check the window and connection.',
  SESSION_REQUEST_PENDING:
    'This task request is still in progress. Wait, then retry request_session with the same request_key and original arguments; do not create another group.',
  SESSION_REQUEST_CONFLICT:
    'This request_key already belongs to a different request. Restore its original browser_id, purpose, urls and title. Generate a fresh key only for a genuinely new task.',
  SESSION_ENDED:
    'This session has ended. Its request_key cannot recreate it while its recovery record is retained. Start a new session with a fresh key only if a new task needs browser access.',
  SESSION_DETACHED:
    'The session is not ready to use. Recheck list_sessions after the browser reconnects or the user confirms Chrome reattachment; do not create a duplicate group.',
  CAPABILITY_UNAVAILABLE:
    'Check the tab capabilities from list_tabs. Screenshots require Chrome or Firefox tabs.captureTab; use get_page_snapshot when screenshots are unavailable.',
  ELEMENT_NOT_FOUND:
    'Use find_elements with exact text or label instead of guessing CSS. If content is still loading, use a bounded readiness wait. After two failed probes, discover evaluate_script for focused read-only DOM inspection.',
  ELEMENT_AMBIGUOUS:
    'Inspect the returned candidates and visibility, then use an explicit ref/document; never select an arbitrary match. Use find_elements for exact text/label lookup or discover evaluate_script for focused read-only inspection.',
  ELEMENT_NOT_VISIBLE:
    'Use inspect_element to diagnose hidden content; reveal it through an appropriate visible control.',
  ELEMENT_OBSCURED: 'Use inspect_element to identify an obstruction before taking another action.',
  ELEMENT_DISABLED: 'Inspect the control and its prerequisites; do not repeatedly click a disabled element.',
  INVALID_SELECTOR:
    'Only standard CSS is accepted, not Playwright :has-text/:text-is/text= selectors. Use find_elements with exact text or label.',
  WAIT_TIMEOUT:
    'Read last_error and readiness details. Inspect the current page before adjusting the selector or wait; do not blindly repeat a mutation.',
  RESULT_TOO_LARGE:
    'Narrow the request (selector, max_elements, limit, fewer fields). For evaluate_script or query_all, pass return_as:"artifact" to store the result and download it instead of reading it inline.',
  ELEMENT_STALE:
    'Refs are valid only for the latest get_page_snapshot of the same document. Take a new snapshot and use its ref and document.',
  TARGET_STALE: 'The page navigated or is still loading. Call wait_for_page, then take a new snapshot.',
  SCRIPT_SYNTAX_ERROR:
    'Fix the script near line/column. The final expression statement is the result; top-level await and return are supported.',
  SCRIPT_RUNTIME_ERROR: 'The script threw in the page. Check line/column and the message; guard optional page globals.',
  INVALID_ARGUMENTS: 'See argument_errors. For unexpected_field, allowed lists the accepted fields.',
  HANDOFF_REQUIRED:
    'This needs the person: call request_handoff with clear instructions (for example to log in), then continue.',
  OUTCOME_UNKNOWN: 'The action may have happened. Inspect the page before retrying.',
};
const STALE_HINTS: Record<string, string> = {
  document_changed:
    'The page navigated since that snapshot (current_document differs). Take a new snapshot and use its refs.',
  ref_from_other_document:
    'That ref was issued for an earlier document in this tab. Take a new snapshot of the current page and use its refs.',
  ref_superseded: 'A newer snapshot replaced that ref. Use refs from your latest snapshot.',
  element_detached: 'The element was removed from the page (for example a menu re-rendered). Take a new snapshot.',
};
function hint(code: string, details: Wire): string | undefined {
  if (code === 'CAPABILITY_UNAVAILABLE' && details.required_extension_version) {
    return `Requires BananaBrowse extension ${details.required_extension_version} or newer. Ask the user to update the extension.`;
  }
  return STALE_HINTS[details.stale_reason] || HINTS[code];
}

const MIME_BY_EXTENSION: Record<string, string> = {
  json: 'application/json',
  ndjson: 'application/x-ndjson',
  jsonl: 'application/x-ndjson',
  csv: 'text/csv',
  html: 'text/html',
  htm: 'text/html',
  md: 'text/markdown',
  txt: 'text/plain',
  gz: 'application/gzip',
  zip: 'application/zip',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};
function shapeOf(value: unknown): Wire {
  if (Array.isArray(value)) {
    const first = value.find((item) => item && typeof item === 'object' && !Array.isArray(item));
    return { type: 'array', length: value.length, ...(first ? { item_keys: Object.keys(first).slice(0, 40) } : {}) };
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    return { type: 'object', keys: keys.slice(0, 40), ...(keys.length > 40 ? { key_count: keys.length } : {}) };
  }
  return { type: value === null ? 'null' : typeof value };
}
function encodeArtifact(value: unknown, args: Wire): { data: Buffer; mime: string; shape?: Wire } {
  const encoding = args.artifact_encoding ?? 'utf8';
  const mimeOr = (fallback: string): string =>
    args.artifact_mime || MIME_BY_EXTENSION[args.artifact_name?.split('.').pop()?.toLowerCase()] || fallback;
  if (typeof value !== 'string') {
    requireValue(encoding === 'utf8', 'INVALID_RESULT');
    return {
      data: Buffer.from(JSON.stringify(value), 'utf8'),
      mime: args.artifact_mime || 'application/json',
      shape: shapeOf(value),
    };
  }
  if (encoding === 'base64') {
    const compact = value.replace(/\s+/g, '');
    requireValue(/^[A-Za-z0-9+/]*={0,2}$/.test(compact) && compact.length % 4 !== 1, 'INVALID_RESULT');
    return { data: Buffer.from(compact, 'base64'), mime: mimeOr('application/octet-stream') };
  }
  const mime = mimeOr('text/plain');
  return { data: Buffer.from(value, 'utf8'), mime, shape: mime === 'application/json' ? jsonShape(value) : undefined };
}
function jsonShape(text: string): Wire | undefined {
  try {
    return shapeOf(JSON.parse(text));
    // eslint-disable-next-line no-catch-all/no-catch-all -- the page chose the bytes; shape is best effort
  } catch {
    return undefined;
  }
}
function storeArtifact(hub: Hub, agentId: string, result: Wire | undefined, args: Wire, source: string): Wire {
  const extracted = source === 'query_all' ? queryResult(result) : undefined;
  const { data, mime, shape } = encodeArtifact(extracted ?? result?.value ?? null, args);
  const meta = hub.artifacts.put(agentId, data, { mime, name: args.artifact_name || null, source });
  return {
    artifact: publicArtifact(hub, meta),
    ...(shape ? { shape } : {}),
    ...(ARTIFACT_TEXT_MIME.test(mime)
      ? {
          preview: data
            .subarray(0, 600)
            .toString('utf8')
            .replace(/\uFFFD+$/, ''),
        }
      : {}),
    ...(extracted
      ? {
          matched_count: extracted.matched_count,
          returned_count: extracted.returned_count,
          truncated: extracted.truncated,
        }
      : { execution_world: result?.execution_world }),
  };
}
export function publicArtifact(hub: Hub, meta: ArtifactMeta): Wire {
  return {
    artifact_id: meta.id,
    name: meta.name,
    mime: meta.mime,
    bytes: meta.bytes,
    sha256: meta.sha256,
    expires_at: new Date(meta.expires_at).toISOString(),
    download_url: `${hub.config.origin}/mcp${hub.agents.get(meta.agent_id)?.key_hash === null ? '' : `/${meta.agent_id}`}?artifact=${meta.id}`,
  };
}
function readArtifact(hub: Hub, agentId: string, args: Wire): Wire {
  const { meta, data } = hub.artifacts.read(agentId, args.artifact_id);
  const offset = Math.min(args.offset ?? 0, data.length);
  let end = Math.min(data.length, offset + (args.max_bytes ?? DEFAULT_ARTIFACT_READ_BYTES));
  const text = ARTIFACT_TEXT_MIME.test(meta.mime);
  // Never split a UTF-8 sequence, so each page decodes cleanly and offsets stay exact.
  if (text) while (end < data.length && end > offset && (data[end]! & 0xc0) === 0x80) end--;
  const slice = data.subarray(offset, end);
  return {
    artifact_id: meta.id,
    offset,
    next_offset: end,
    total_bytes: data.length,
    eof: end >= data.length,
    encoding: text ? 'utf8' : 'base64',
    data: text ? slice.toString('utf8') : slice.toString('base64'),
  };
}

function validateUrls(args: Wire): ArgumentError[] {
  if (!Object.hasOwn(args, 'urls')) return [];
  const urls = args.urls;
  if (!Array.isArray(urls)) return [{ field: 'urls', reason: 'expected_array' }];
  if (urls.length > SESSION_TAB_LIMIT)
    return [{ field: 'urls', reason: 'too_long', limits: { maximum: SESSION_TAB_LIMIT } }];
  return urls.flatMap((url, index) =>
    schemaArgumentErrors({ properties: { url: urlField } } as Partial<OperationSpec> as OperationSpec, { url }).map(
      (error) => ({ ...error, field: `urls[${index}]` }),
    ),
  );
}

export async function callTool(
  name: string,
  args: Wire,
  agent: Agent,
  hub: Hub,
  signal?: AbortSignal,
  elicit?: Elicit,
): Promise<Wire> {
  let fillProgress: Wire | undefined;
  try {
    requireValue(hub.agents.get(agent.id) === agent, 'NOT_AUTHORIZED', 401);
    const tool = tools.find((t) => t.name === name);
    requireValue(tool, 'UNKNOWN_TOOL');
    const properties = { ...tool.inputSchema.properties };
    if (Object.hasOwn(properties, 'description')) properties.description = DESCRIPTION_SCHEMA;
    if (name === 'request_handoff') properties.instructions = HANDOFF_SCHEMA.properties.instructions;
    const urls = Object.hasOwn(properties, 'urls');
    delete properties.urls;
    const scalar = urls ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'urls')) : args;
    requireArguments([
      ...schemaArgumentErrors(
        { ...tool.inputSchema, properties, required: tool.inputSchema.required } as OperationSpec,
        scalar,
      ),
      ...(urls ? validateUrls(args) : []),
    ]);
    if (name === 'fill_form') {
      requireArguments(
        args.fields.flatMap((field: Wire, index: number) => {
          const { kind = 'text', ...edit } = field;
          const operation = FILL_OPERATIONS[kind];
          const errors = operationArgumentErrors(operation, edit);
          if (kind === 'radio' && edit.checked === false)
            errors.push({ field: 'checked', reason: 'radio_requires_true' });
          return errors.map((error) => ({ ...error, field: `fields[${index}].${error.field}` }));
        }),
      );
    }
    const credentials = { agentId: agent.id, sessionToken: args.session_token };
    if (requiresElicitation(name, args)) requireValue(elicit, 'ELICITATION_UNSUPPORTED');
    let result: Wire | undefined;
    if (name === 'pair_browser')
      result = await hub.pairBrowser(
        agent.id,
        args.code,
        (args.timeout_seconds ?? 300) * 1000,
        signal,
        undefined,
        elicit,
      );
    else if (name === 'list_browsers') result = hub.listBrowsers(agent.id);
    else if (name === 'unpair_browser') result = hub.unpairBrowser(agent.id, args.browser_id);
    else if (name === 'request_session') result = await hub.requestSession(agent.id, args, signal, elicit);
    else if (name === 'list_sessions') result = hub.listSessions(agent.id);
    else if (name === 'end_session') {
      if (args.close_tabs !== true)
        result = await hub.endSessionByAgent(credentials, args.session_id, args.close_tabs === false, signal);
      else {
        requireArguments(Object.hasOwn(args, 'description') ? [] : [{ field: 'description', reason: 'required' }]);
        result = await hub.closeSessionTabs(
          credentials,
          args.session_id,
          args.description,
          (args.timeout_seconds ?? 300) * 1000,
          signal,
          elicit,
        );
      }
    } else if (name === 'close_tab') {
      result = await hub.closeTab(
        credentials,
        args.tab_id,
        args.description,
        (args.timeout_seconds ?? 300) * 1000,
        signal,
        elicit,
      );
    } else if (name === 'list_tabs') result = hub.listTabs(credentials, args.session_id);
    else if (name === 'create_tab') {
      result = (await hub.createTab(
        credentials,
        args.session_id,
        args.url === undefined ? {} : { url: args.url },
        args.description,
        signal,
      )) as Wire | undefined;
    } else if (name === 'report_progress') result = hub.reportProgress(credentials, args.session_id, args.message);
    else if (name === 'list_artifacts') result = hub.artifacts.list(agent.id).map((meta) => publicArtifact(hub, meta));
    else if (name === 'read_artifact') result = readArtifact(hub, agent.id, args);
    else if (name === 'fill_form') {
      hub.requireFeature(
        credentials,
        args.tab_id,
        args.fields.some((field: Wire) => field.kind !== undefined || field.index !== undefined)
          ? 'form_semantics'
          : 'form_tools',
      );
      const receipts: Wire[] = [];
      fillProgress = { completed_count: 0, field_index: 0, phase: 'fill' };
      for (const [index, field] of args.fields.entries()) {
        fillProgress.field_index = index;
        const { kind = 'text', ...edit } = field;
        const operation = FILL_OPERATIONS[kind];
        const receipt = await hub.operate(
          credentials,
          args.tab_id,
          operation,
          {
            ...edit,
            timeout_ms: 0,
            ...(operation === 'type_text' ? { expected_value: edit.expected_value ?? edit.text } : {}),
          },
          args.description,
          0,
          signal,
        );
        if (operation === 'select_option')
          requireValue(
            (receipt as Wire)?.selected === true ||
              (edit.value !== undefined && (receipt as Wire)?.selected === edit.value),
            'INVALID_RESULT',
          );
        receipts.push(
          operation === 'select_option'
            ? { selected: true, input_mode: (receipt as Wire).input_mode }
            : (receipt as Wire),
        );
        fillProgress.completed_count = receipts.length;
      }
      result = { completed_count: receipts.length, fields: receipts };
      if (args.observe !== false) {
        fillProgress.phase = 'observe';
        delete fillProgress.field_index;
        result.snapshot = await hub.operate(
          credentials,
          args.tab_id,
          'get_page_snapshot',
          { max_output_bytes: 8192 },
          args.description,
          0,
          signal,
        );
      }
    } else if (name === 'request_handoff') {
      const { tab_id, session_token, timeout_seconds, ...handoff } = args;
      result = (await hub.operate(
        credentials,
        tab_id,
        name,
        handoff,
        null,
        (timeout_seconds ?? 300) * 1000,
        signal,
        elicit,
      )) as Wire | undefined;
    } else {
      const { tab_id, session_token, description: intent, ...operationArgs } = args;
      result = (await hub.operate(credentials, tab_id, name, operationArgs, intent, 0, signal)) as Wire | undefined;
    }
    if (name === 'get_screenshot') {
      requireValue(
        result?.mimeType === 'image/png' &&
          typeof result.data === 'string' &&
          result.data.length <= 8 * 1024 * 1024 &&
          /^[A-Za-z0-9+/]*={0,2}$/.test(result.data) &&
          Buffer.from(result.data, 'base64')
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
        'INVALID_RESULT',
      );
      return { content: [{ type: 'image', data: result.data, mimeType: 'image/png' }] };
    }
    if (['read_artifact', 'list_artifacts'].includes(name)) return textResult(result);
    try {
      if (['evaluate_script', 'query_all'].includes(name) && args.return_as === 'artifact') {
        return textResult(storeArtifact(hub, agent.id, result, args, name));
      }
      return textResult(compactResult(name, result, args));
    } catch (error) {
      if (['RESULT_TOO_LARGE', 'INVALID_RESULT', 'INVALID_ARGUMENT'].includes((error as CodedError).code)) {
        throw Object.assign(new Fault((error as CodedError).code), errorDetails(error));
      }
      throw error;
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- tool boundary: every failure becomes an MCP error result
  } catch (error) {
    const code = failureCode(error);
    audit('mcp_tool_failure', { agent_id: agent.id, code, ...inspectionErrorDetails(error as Wire) });
    const diagnostics = agentDiagnostics((error as Wire | undefined)?.diagnostics);
    const details = errorDetails({ ...(error as Wire), code });
    const advice = hint(code, details);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: code,
            ...validationDetails(error),
            ...waitErrorDetails(error as Wire),
            ...inspectionErrorDetails(error as Wire),
            ...dispatchDetails(error),
            ...details,
            ...(diagnostics ? { diagnostics } : {}),
            ...(fillProgress ? { fill_progress: fillProgress } : {}),
            ...(advice ? { hint: advice } : {}),
          }),
        },
      ],
    };
  }
}
interface McpSession {
  agent: Agent;
  server: Server;
  transport: StreamableHTTPServerTransport;
  requests: Map<string | number, AbortSignal>;
  active: number;
  lastUsed: number;
}

export class McpSessions {
  private readonly sessions = new Map<string, McpSession>();
  constructor(private readonly hub: Hub) {}

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((entry) => this.dispose(entry)));
  }

  private dispose(entry: McpSession): Promise<void> {
    const id = entry.transport.sessionId;
    if (id) this.sessions.delete(id);
    return entry.server.close();
  }

  async handle(req: IncomingMessage, res: ServerResponse, body: Wire | undefined, agent: Agent): Promise<void> {
    const hub = this.hub;
    const now = Date.now();
    for (const entry of this.sessions.values()) {
      if (hub.agents.get(entry.agent.id) !== entry.agent || (!entry.active && now - entry.lastUsed > 30 * 60_000)) {
        await this.dispose(entry);
      }
    }
    const id = req.headers['mcp-session-id'];
    requireValue(id === undefined || typeof id === 'string', 'INVALID_ARGUMENTS');
    let entry = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (id) requireValue(entry && entry.agent === agent, 'NOT_FOUND', 404);
    const ephemeral = !id && body?.method !== 'initialize';
    if (!entry) {
      requireValue(req.method === 'POST', 'METHOD_NOT_ALLOWED', 405);
      requireValue(this.sessions.size < 1024, 'RATE_LIMITED', 429);
      const requests = new Map<string | number, AbortSignal>();
      const server = new Server(
        { name: 'bananabrowse', version: SERVICE_VERSION },
        { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
      );
      server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
      server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
        const requestSignal = requests.get(extra.requestId);
        const signal = requestSignal ? AbortSignal.any([requestSignal, extra.signal]) : extra.signal;
        const capabilities = server.getClientCapabilities()?.elicitation;
        const supported = capabilities && (capabilities.form !== undefined || !Object.keys(capabilities).length);
        const elicit: Elicit | undefined = supported
          ? async (prompt, options) => {
              const remaining = options.deadline - hub.now();
              requireValue(remaining > 0, 'COMMAND_EXPIRED');
              try {
                return await extra.sendRequest({ method: 'elicitation/create', params: prompt }, ElicitResultSchema, {
                  timeout: remaining,
                  signal: options.signal ?? signal,
                });
              } catch (error) {
                if (options.signal?.aborted || signal.aborted) throw new Fault('COMMAND_CANCELLED');
                if (error instanceof McpError && error.code === ErrorCode.RequestTimeout)
                  throw new Fault('COMMAND_EXPIRED');
                throw new Fault('ELICITATION_FAILED');
              }
            }
          : undefined;
        return callTool(request.params.name, request.params.arguments || {}, agent, hub, signal, elicit);
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: ephemeral ? undefined : () => randomUUID(),
        enableJsonResponse: ephemeral,
        onsessioninitialized: (sessionId) => {
          this.sessions.set(sessionId, entry!);
        },
      });
      entry = { agent, server, transport, requests, active: 0, lastUsed: now };
      await server.connect(transport);
    }
    const requestId = body?.method === 'tools/call' ? body.id : undefined;
    if (typeof requestId === 'string' || typeof requestId === 'number')
      requireValue(!entry.requests.has(requestId), 'INVALID_ARGUMENTS');
    entry.active++;
    entry.lastUsed = now;
    const disconnected = new AbortController();
    const closed = () => {
      if (!res.writableFinished) disconnected.abort();
    };
    res.on('close', closed);
    if (typeof requestId === 'string' || typeof requestId === 'number') {
      entry.requests.set(requestId, disconnected.signal);
    }
    const streaming =
      body?.method === 'tools/call' && requiresElicitation(body.params?.name, body.params?.arguments ?? {});
    const keepalive = streaming
      ? setInterval(() => {
          if (
            res.headersSent &&
            !res.writableEnded &&
            !res.destroyed &&
            String(res.getHeader('content-type')).startsWith('text/event-stream') &&
            !res.writableNeedDrain
          ) {
            res.write(': waiting for the user\n\n');
          }
        }, 15_000)
      : null;
    keepalive?.unref();
    try {
      await entry.transport.handleRequest(req, res, body);
    } finally {
      res.off('close', closed);
      if (keepalive) clearInterval(keepalive);
      entry.active--;
      entry.lastUsed = Date.now();
      if (requestId !== undefined) entry.requests.delete(requestId);
      if (ephemeral || req.method === 'DELETE') await this.dispose(entry);
    }
  }
}
