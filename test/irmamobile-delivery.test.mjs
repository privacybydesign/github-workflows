// Runs the shell steps of the irmamobile delivery workflows that decide what goes to the
// stores: a wrong answer there uses up a build number or leaves a release out.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const DELIVERY = workflow('irmamobile-delivery.yml');
const DRY_RUN = workflow('irmamobile-dry-run-distribution.yml');
const PUBSPEC = 'yivi_app/pubspec.yaml';

// The `run: |` blocks of the steps with this name, without their indentation.
function scripts(source, name) {
  const blocks = source
    .split(/^ {6}- /m)
    .filter((step) => step.startsWith(`name: ${name}\n`))
    .map((step) => step.match(/^ {8}run: \|\n((?: {10}.*\n|\n)+)/m)[1].replace(/^ {10}/gm, ''));
  assert.notEqual(blocks.length, 0, `no step "${name}"`);
  return blocks;
}

function checkout(t, version) {
  const dir = mkdtempSync(join(tmpdir(), 'irmamobile-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'yivi_app'));
  mkdirSync(join(dir, 'fastlane/profiles'), { recursive: true });
  const write = (v) => writeFileSync(join(dir, PUBSPEC), `name: yivi_app\n${v ? `version: ${v}\n` : ''}environment:\n  sdk: ^3.0.0\n`);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (v) => {
    write(v);
    git('add', PUBSPEC);
    git('commit', '-q', '--allow-empty', '-m', 'version');
    return git('rev-parse', 'HEAD');
  };
  // The way GitHub runs `shell: bash`.
  const run = (script, env = {}) =>
    spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(dir, 'output'), ...env },
    });
  const read = (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : '');
  git('init', '-q');
  write(version);
  return { commit, run, read };
}

describe('Detect build number increase', () => {
  const [script] = scripts(DELIVERY, 'Detect build number increase');
  const cases = [
    ['a higher build number', '8.6.0+10', '8.7.0+11', 'true'],
    ['a higher build number with more digits', '8.6.0+9', '8.6.0+10', 'true'],
    ['only another semver', '8.6.0+10', '8.7.0+10', 'false'],
    ['no change', '8.6.0+10', '8.6.0+10', 'false'],
    ['a lower build number', '8.6.0+10', '8.5.0+9', 'false'],
  ];
  for (const [name, before, after, increased] of cases) {
    test(`${name}: increased=${increased}`, (t) => {
      const { commit, run, read } = checkout(t);
      const sha = commit(before);
      commit(after);
      const result = run(script, { BEFORE_SHA: sha });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(read('output'), `increased=${increased}\n`);
    });
  }

  test('a previous commit that is not in the clone counts as no increase', (t) => {
    const { commit, run, read } = checkout(t);
    commit('8.6.0+10');
    const result = run(script, { BEFORE_SHA: '0'.repeat(40) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('output'), 'increased=false\n');
  });

  test('a pubspec without a build number fails the job', (t) => {
    const { commit, run } = checkout(t);
    const sha = commit('8.6.0+10');
    commit('8.6.0');
    const result = run(script, { BEFORE_SHA: sha });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^::error::No build number/m);
  });
});

describe('store credentials', () => {
  const KEY = Buffer.from('key').toString('base64');
  const stores = [
    {
      step: 'Decode App Store Connect API key',
      env: { APP_STORE_CONNECT_KEY: KEY, APP_STORE_CONNECT_KEY_ID: 'id', APP_STORE_CONNECT_ISSUER_ID: 'issuer' },
      file: 'fastlane/profiles/app_store_connect_key.p8',
    },
    {
      step: 'Decode Google Play service account key',
      env: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: KEY },
      file: 'fastlane/profiles/play_service_account.json',
    },
  ];
  for (const { step, env, file } of stores) {
    const [script] = scripts(DELIVERY, step);

    test(`${step}: with all secrets the build is uploaded`, (t) => {
      const { run, read } = checkout(t);
      const result = run(script, env);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(read(file), 'key');
      assert.equal(read('output'), 'present=true\n');
    });

    for (const missing of Object.keys(env)) {
      test(`${step}: without ${missing} the upload is skipped with a warning`, (t) => {
        const { run, read } = checkout(t);
        const result = run(script, { ...env, [missing]: '' });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^::warning::Not uploaded/m);
        assert.equal(read('output'), '');
      });
    }
  }
});

describe('Raise the version for this run', () => {
  const blocks = scripts(DRY_RUN, 'Raise the version for this run');

  test('is the same for iOS and Android', () => {
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0], blocks[1]);
  });

  test('raises the patch version and the build number, and nothing else', (t) => {
    const { run, read } = checkout(t, '8.6.9+4194531');
    const before = read(PUBSPEC);
    const result = run(blocks[0]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read(PUBSPEC), before.replace('8.6.9+4194531', '8.6.10+4194532'));
  });

  test('a pubspec without a build number fails the job', (t) => {
    const { run } = checkout(t, '8.6.0');
    assert.equal(run(blocks[0]).status, 1);
  });
});
