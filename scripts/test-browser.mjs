// Runs the real-browser suite in the pinned Playwright image; host browsers are never used.
// Extra arguments go to `playwright test` (e.g. a spec filter). Build first.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the tag in step with @playwright/test in bananabrowse-mcp/package.json.
const IMAGE =
  'mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = [
  'run',
  '--rm',
  '--pull=never',
  '--network=none',
  '--userns=keep-id',
  '--shm-size=512m',
  '--cpus=1',
  '--memory=2g',
  '--pids-limit=256',
  '-v',
  `${root}:/work:rw`,
  '-w',
  '/work/bananabrowse-mcp',
];
// A verified Mozilla Firefox 153+ release, required for the full Firefox restart gate.
const firefox = process.env.BANANABROWSE_FIREFOX_BINARY;
if (firefox) {
  args.push(
    '-v',
    `${path.dirname(path.resolve(firefox))}:/opt/firefox:ro`,
    '-e',
    `BANANABROWSE_FIREFOX_BINARY=/opt/firefox/${path.basename(firefox)}`,
  );
}
args.push(
  IMAGE,
  'node',
  'node_modules/@playwright/test/cli.js',
  'test',
  '--workers=1',
  '--config',
  '../bananabrowse-extension/playwright.config.cjs',
  ...process.argv.slice(2),
);

const result = spawnSync('podman', args, { stdio: 'inherit' });
if (result.error) {
  console.error(`Cannot run podman: ${result.error.message}. Pull the image with: podman pull ${IMAGE}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
