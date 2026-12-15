// Runs the shell steps of actions/upload-dart-symbols with a stand-in for curl and
// sentry-cli, to pin down which failures may fail a delivery build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const action = readFileSync(new URL('../actions/upload-dart-symbols/action.yml', import.meta.url), 'utf8');

// The `run: |` block of a step, without its indentation.
function script(name) {
  const step = action.split(/^ {4}- name: /m).find((s) => s.startsWith(`${name}\n`));
  assert.ok(step, `no step "${name}"`);
  const block = step.match(/^ {6}run: \|\n((?: {8}.*\n|\n)+)/m);
  assert.ok(block, `step "${name}" has no run block`);
  return block[1].replace(/^ {8}/gm, '');
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'upload-dart-symbols-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = (name, body) => {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  // The way GitHub runs `shell: bash`.
  const run = (name, env) =>
    spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script(name)], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        RUNNER_OS: 'Linux',
        RUNNER_ARCH: 'X64',
        GITHUB_OUTPUT: join(dir, 'output'),
        ...env,
      },
    });
  const output = () => (existsSync(join(dir, 'output')) ? readFileSync(join(dir, 'output'), 'utf8') : '');
  return { executable, run, output };
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const DOWNLOADS = 'while [ "$1" != --output ]; do shift; done; printf binary > "$2"';

test('a download with the pinned checksum makes the upload run', (t) => {
  const { executable, run, output } = setup(t);
  executable('curl', DOWNLOADS);
  const result = run('Download sentry-cli', { SENTRY_CLI_VERSION: '1', SHA256_LINUX_X64: sha256('binary') });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(output(), 'ready=true\n');
});

test('a failed download is a warning and skips the upload', (t) => {
  const { executable, run, output } = setup(t);
  executable('curl', 'exit 22');
  const result = run('Download sentry-cli', { SENTRY_CLI_VERSION: '1', SHA256_LINUX_X64: sha256('binary') });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^::warning::.*could not be downloaded/m);
  assert.equal(output(), '');
});

test('a wrong checksum fails the job', (t) => {
  const { executable, run, output } = setup(t);
  executable('curl', DOWNLOADS);
  const result = run('Download sentry-cli', { SENTRY_CLI_VERSION: '1', SHA256_LINUX_X64: sha256('other') });
  assert.notEqual(result.status, 0);
  assert.equal(output(), '');
});

test('the symbols are uploaded, without an empty SENTRY_URL', (t) => {
  const { executable, run } = setup(t);
  executable('sentry-cli', 'echo "args: $*, url: ${SENTRY_URL-unset}"');
  const result = run('Upload Dart symbols', { SENTRY_URL: '', SYMBOLS_PATH: 'symbols' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'args: debug-files upload symbols, url: unset\n');
});

test('a refused upload is a warning', (t) => {
  const { executable, run } = setup(t);
  executable('sentry-cli', 'echo "error: Invalid token (http status: 401)" >&2; exit 1');
  const result = run('Upload Dart symbols', { SENTRY_URL: '', SYMBOLS_PATH: 'symbols' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^::warning::Dart symbols not uploaded to Sentry/m);
  assert.match(result.stderr, /Invalid token/);
});
