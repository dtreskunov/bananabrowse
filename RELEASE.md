# Release Process

This document describes how to cut a versioned release of BananaBrowse and what happens automatically as a result.

## Fork releases (dtreskunov/bananabrowse)

The fork publishes tested betas manually: compiled Chrome and Firefox ZIPs, a
tracked-source service ZIP and `SHA256SUMS`. The service, packages, tags and
asset filenames use one semver version (now `1.0.0-beta.9`). Browser manifests
only accept up to four integers, so they carry a numeric `version` that sorts
below the final release. Chrome also carries the semver in `version_name`;
Firefox rejects that key and shows the package version in the app window:
`1.0.0-beta.N` ships as `0.9.0.N`, and `1.0.0` as `1.0.0`. Bump
`EXTENSION_FEATURES` in `shared/protocol.ts` to the numeric `version` that
first supports a new extension capability.

v6 is a clean break (wire v6, schema 6). Follow [the upgrade notes](docs/V6-UPGRADE.md).
6.1 (artifacts, agent-facing error details) keeps wire v6 and schema 6; see the
6.0 → 6.1 section of the upgrade notes. 6.1.0-beta.2 (extension 6.1.1) is an
internal refactor with no protocol or behaviour change; 6.1.0-beta.3 is
service-only (stale-browser cleanup) and keeps extension 6.1.1. 6.1.0-beta.4
(extension 6.1.2) added closing tabs; 6.1.0-beta.5 (extension 6.1.3) makes every
close wait for the user's approval. 6.1.0-beta.6 (extension 6.1.4) moves the
service, extension and UI to strict TypeScript with no behaviour change; the
service now runs from `dist/` after `npm run build:service`. Those were all
DomAgent releases. BananaBrowse 1.0.0-beta.1 renames the project and restarts
versioning, with no compatibility for DomAgent installs; see the last section
of the upgrade notes.

BananaBrowse 1.0.0-beta.2 (extension 0.9.0.2) adds `query_all`, agent guidance
and session-connection lifecycle fixes. Wire v6 and schema 6 are unchanged;
existing BananaBrowse registrations, pairings and sessions are retained.

BananaBrowse 1.0.0-beta.3 validates full inventories before publishing updates
and reports sessions attached only after a successful first sync. This is a
service fix; beta.2 extensions continue to work. Extension assets are versioned
0.9.0.3 with no runtime change. Always upgrade the server before extensions;
there is no newer-extension/older-server compatibility negotiation.

BananaBrowse 1.0.0-beta.4 (extension 0.9.0.4) adds per-session completion
consent, one-hour idle group collapse, task-owned sessions and OAuth updates.
It retains beta.3's validation/readiness fixes. Upgrade the service first,
then the extension and agent tool definitions. Tokenless sessions must be
replaced with fresh task-owned sessions; browser registrations/pairings remain.

BananaBrowse 1.0.0-beta.5 (extension 0.9.0.5) adds actionable discovery and
ambiguity candidates, value-free form verification, concise descriptions,
sequential fill-and-observe and recovery guidance. Wire/schema stay at 6.
Upgrade the service first, then extensions and agent tool definitions. Existing
task-owned sessions survive; new form tools require the updated extension.

BananaBrowse 1.0.0-beta.6 (extension 0.9.0.6) adds application-aware form
inspection, typed batch filling, combobox suggestions, scoped discovery and
form-first compact snapshots. Direct companion tools are advertised through
advisory MCP metadata. Upgrade the service first, then extensions and agent
tool definitions; wire v6, schema 6, pairings and task-owned sessions are retained.

BananaBrowse 1.0.0-beta.7 (extension 0.9.0.7) routes agent-triggered pairing,
session creation, handoff completion and explicit tab-close consent through MCP
form elicitation. Clients must present requests to the correct user, never
auto-accept. Browser OS permissions and OAuth bootstrap remain local. See
[the upgrade and rollback notes](docs/V6-UPGRADE.md#mcp-elicitation-prompts).

**Beta.7 qualification exception (2026-12-01):** the operator explicitly
waived full-browser qualification for this prerelease after reviewing the
results: 173 unit/MCP/extension/UI tests passed; service and extension builds
and canonical checks passed; both existing Chromium extension cases passed.
Playwright-patched Firefox 159.0 failed with
`Native Firefox RDP reply timed out: server1.conn0.webExtensionDescriptor34`;
the remaining 24 browser cases did not run. The cause of the timeout is
unconfirmed. Beta.7 does not claim complete Firefox/native API/restart or
full-browser qualification. Its release notes must retain these limitations.
This exception applies only to beta.7, not the general release gate below.

BananaBrowse 1.0.0-beta.8 (extension 0.9.0.8) removes page-data redaction:
reads return form-control values, `query_all` resolves duplicate matches with
identical data and reports differing ones as a per-field `ambiguous` issue
instead of failing, and new sessions report their start URL as loading from
the first sync so an immediate `wait_for_page` no longer races `about:blank`.
Upgrade the service first, then the extension; see
[the upgrade notes](docs/V6-UPGRADE.md#page-data-is-no-longer-redacted).
Qualified with 170 unit/MCP/extension and 5 UI tests, `npm run check`, both
extension builds and all 27 real-browser cases in the pinned Playwright 1.65.2
image (`sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5`):
Chromium and Playwright Firefox for page-helper suites, and official Mozilla
Firefox 162.0 (signature-verified `SHA256SUMS`, mounted read-only) for the
native Firefox extension, `userScripts.execute` and full-restart case.

BananaBrowse 1.0.0-beta.9 (extension 0.9.0.9) makes OAuth the only agent
authentication: clients identify with a client ID metadata document (dynamic
client registration and API keys are removed, along with their identities,
pairings and tokens), approval must happen in the browser where the
authorization page is open (proved by a page cookie, so a relayed pairing code
is refused), and the agent is paired only when its authorization code is
redeemed. Agent names are shown as unverified. The extension adds the
`cookies` permission. Upgrade the service and extension together, then
reconnect agents; see [the upgrade notes](docs/V6-UPGRADE.md).
Qualified with 173 unit/MCP/extension and 5 UI tests, `npm run check`, both
extension builds and all 27 real-browser cases in the same pinned Playwright
image, with official Mozilla Firefox 162.0.2 (signature-verified `SHA256SUMS`,
mounted read-only) for the native Firefox extension and full-restart case.

Before tagging, run the unit/MCP tests, build both extensions, run the
real-browser extension suite (`npm run test:browser`; Chromium and Firefox 153+ over native RDP) and `npm run check` (formatting, lint,
typecheck and syntax check), then commit
and tag the exact tested revision. Package only the built extension directories
and `git archive` source; never include runtime state, credentials, browser test
profiles or `node_modules`. Publish all assets together, download them again and
verify their hashes. Firefox ZIPs are unsigned temporary add-ons.

The pinned Playwright 1.65.2 container's bundled Firefox cannot pass full
restart recovery (its `playwright.cfg` disables session restore), so run the
Firefox extension/RDP suite against a signature-verified Mozilla Firefox 153+
release selected with `BANANABROWSE_FIREFOX_BINARY`. DOM-only tests are not a
substitute. Record the image digest and browser version. The Firefox 153
minimum is functional, not waived. See [the test policy](bananabrowse-extension/test/README.md).

The source ZIP contains TypeScript, not runnable JavaScript. To deploy it, run
`npm ci && npm run build:service` in `bananabrowse-mcp/` and start
`dist/bananabrowse-mcp/index.js` (see `deployment/bananabrowse.service`).

Manual checksums verify asset integrity, not SLSA provenance. Never force-update
an existing release tag.

For manual fork releases, include `[skip ci]` in the release commit to avoid the
inherited auto-release workflow. Create a draft release, upload all tested
assets and checksums, then publish the draft as a prerelease. Verify downloaded
assets against `SHA256SUMS`. The inherited workflows below do not implement
this manual fork process and must not be used to package fork betas.

---

## What Gets Released

Each release produces three artifacts:

| Artifact | Description |
|----------|-------------|
| `bananabrowse-chrome-<version>.zip` | Chrome extension archive — load via `chrome://extensions` |
| `bananabrowse-firefox-<version>.xpi` | Firefox extension archive — load via `about:debugging` |
| `bananabrowse-mcp-<version>.tgz` | MCP server Node.js package |

A signed **SLSA Level 3 provenance file** (`multiple.intoto.jsonl`) is also attached to every release. It cryptographically links each artifact to the exact source commit and build workflow that produced it.

---

## Automated Pipeline

```
Developer pushes a git tag  (v0.2.0)
           │
           ▼
  release.yml workflow runs
  - Validates tag matches package.json version
  - Creates GitHub release  ──────────────────────────────────┐
                                                              │  "release created" event
                                                              ▼
                                          generator-generic-ossf-slsa3-publish.yml runs
                                          - Packages Chrome ZIP
                                          - Packages Firefox XPI
                                          - Packages MCP server tgz
                                          - SHA-256 hashes all three
                                          - SLSA generator signs provenance
                                            using GitHub OIDC token (non-falsifiable)
                                          - Uploads artifacts + provenance to release
```

---

## Pre-Release Checklist

Before tagging a release, go through this checklist:

- [ ] All tests pass (manual test checklist in [CONTRIBUTING.md](CONTRIBUTING.md))
- [ ] Extension loads without errors in Chrome (latest stable)
- [ ] Extension loads without errors in Firefox 109+
- [ ] MCP server starts without errors: `cd bananabrowse-mcp && npm run build:service && npm start`
- [ ] End-to-end: at least `navigate`, `click`, `get_screenshot` work correctly
- [ ] **`bananabrowse-mcp/package.json` version is updated** to match the new tag
- [ ] `CHANGELOG.md` is updated (if you maintain one)

---

## How to Cut a Release

### Step 1 — Update the version in package.json

```bash
# Edit bananabrowse-mcp/package.json and set "version" to the new version
# Example: "version": "0.2.0"
```

Commit the version bump:

```bash
git add bananabrowse-mcp/package.json
git commit -m "update version to 0.2.0"
git push origin main
```

### Step 2 — Tag the release

The tag must match the format `v<major>.<minor>.<patch>` exactly.

```bash
git tag v0.2.0
git push origin v0.2.0
```

> Pushing the tag triggers the `release.yml` workflow automatically.

### Step 3 — Monitor the workflows

Go to the **Actions** tab on GitHub and watch:

1. **Release** workflow — validates version and creates the GitHub release
2. **SLSA generic generator** workflow — builds artifacts, signs provenance, uploads to release

Both must complete with a green checkmark. If either fails, see [Troubleshooting](#troubleshooting) below.

### Step 4 — Verify the release

On the **Releases** page, confirm the release has:

- `bananabrowse-chrome-<version>.zip`
- `bananabrowse-firefox-<version>.xpi`
- `bananabrowse-mcp-<version>.tgz`
- `multiple.intoto.jsonl` (the SLSA provenance file)

---

## Verifying Provenance (for Users)

Users who want to verify that a release artifact was produced from the official source and build pipeline can use the [slsa-verifier](https://github.com/slsa-framework/slsa-verifier) tool.

### Install the verifier

```bash
go install github.com/slsa-framework/slsa-verifier/v2/cli/slsa-verifier@latest
```

Or download a pre-built binary from the [slsa-verifier releases page](https://github.com/slsa-framework/slsa-verifier/releases).

### Verify an artifact

```bash
# Download the artifact and provenance from the GitHub release, then:
slsa-verifier verify-artifact bananabrowse-chrome-0.2.0.zip \
  --provenance-path multiple.intoto.jsonl \
  --source-uri github.com/dtreskunov/bananabrowse

slsa-verifier verify-artifact bananabrowse-firefox-0.2.0.xpi \
  --provenance-path multiple.intoto.jsonl \
  --source-uri github.com/dtreskunov/bananabrowse

slsa-verifier verify-artifact bananabrowse-mcp-0.2.0.tgz \
  --provenance-path multiple.intoto.jsonl \
  --source-uri github.com/dtreskunov/bananabrowse
```

A successful verification prints:

```
Verified build using builder "https://github.com/slsa-framework/slsa-github-generator/.github/workflows/generator_generic_slsa3.yml@refs/tags/v1.4.0" at commit <SHA>
PASSED: SLSA verification passed
```

This confirms:
- The artifact was built from the `dtreskunov/bananabrowse` repository
- The build ran on GitHub Actions (not a developer's local machine)
- The exact source commit is recorded and tamper-evident
- The provenance was signed with GitHub's OIDC token (not a long-lived secret)

---

## Pre-Release / Beta Tags

To cut a pre-release, append a hyphen suffix to the tag:

```bash
git tag v0.2.0-beta.1
git push origin v0.2.0-beta.1
```

The `release.yml` workflow automatically marks releases with a hyphen in the tag name as **pre-release** on GitHub. The SLSA workflow still runs and attaches provenance.

---

## Troubleshooting

### "version mismatch" error in Release workflow

The git tag version does not match `bananabrowse-mcp/package.json`. Update `package.json` first, push to `main`, then re-create the tag:

```bash
git tag -d v0.2.0          # delete local tag
git push --delete origin v0.2.0  # delete remote tag
# fix package.json, commit, push
git tag v0.2.0
git push origin v0.2.0
```

### SLSA workflow fails at provenance step

This is most often a permissions issue. Confirm the repository has:

- **Settings → Actions → General → Workflow permissions** set to **"Read and write permissions"**
- **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests** — not required but good practice

### Artifact upload fails

If the Release workflow created the release but the artifact upload in the SLSA workflow fails, you can re-run just the SLSA workflow from the **Actions** tab without re-tagging.

---

## SLSA Level 3 Compliance Notes

This project meets SLSA Level 3 via the `slsa-framework/slsa-github-generator`:

| SLSA requirement | How it is met |
|-----------------|---------------|
| Hosted build platform | GitHub Actions (ubuntu-latest ephemeral runner) |
| Isolated build | Fresh runner per workflow run, no persistent state |
| Scripted build | All build steps defined in version-controlled `.github/workflows/` |
| Non-falsifiable provenance | Signed with GitHub OIDC token (short-lived, bound to workflow run) |
| Authenticated provenance | `id-token: write` permission used only in the provenance job |
| Complete provenance | Source URI, commit SHA, workflow ref, build trigger all recorded |

For full SLSA L3 compliance, also ensure:

- Branch protection on `main` is enabled (require PR reviews, no direct push)
- All workflow action references are pinned to commit SHAs (not floating version tags) in production
