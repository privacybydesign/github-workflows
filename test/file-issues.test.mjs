// Tests for actions/file-issues/file-issues.sh.
//
// The script runs with a stub `gh` first on PATH. The stub records every
// invocation (its argv, and the body it was handed) and answers from a JSON
// file the test writes. Nothing here talks to GitHub.
//
// "case N" in a test name is the acceptance case the test covers: the ten
// cases the action was specified with.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'actions/file-issues/file-issues.sh');
const ACTION = join(ROOT, 'actions/file-issues/action.yml');

const LABEL = 'ci-report';
const REPO = 'octo/repo';
const RUN_URL = 'https://github.com/octo/repo/actions/runs/42';

// --- the gh stub -------------------------------------------------------------

// Config (GH_STUB_CONFIG, a JSON file):
//   issues    what `issue list` prints: an array, or a string printed as is
//   comments  { "<issue number>": array or raw string } for `api .../comments`
//   fail      [{ cmd, nth?, exit? }]: the nth call of cmd (every call when nth
//             is absent) prints nothing and exits non-zero
// Log (GH_STUB_LOG): one JSON object per call, { cmd, argv, body }.
// It prints whatever fields the config holds: it does not apply --json.
const GH_STUB = String.raw`
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const config = JSON.parse(readFileSync(process.env.GH_STUB_CONFIG, 'utf8'));
const log = process.env.GH_STUB_LOG;

// The body gh would send, whether it was given inline or as a file.
const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
let body = valueOf('--body') ?? null;
if (valueOf('--body-file') !== undefined) body = readFileSync(valueOf('--body-file'), 'utf8');

const cmd = argv[0] === 'api' ? 'api' : argv.slice(0, 2).join(' ');
const earlier = existsSync(log)
  ? readFileSync(log, 'utf8').split('\n').filter(Boolean).filter((line) => JSON.parse(line).cmd === cmd).length
  : 0;
appendFileSync(log, JSON.stringify({ cmd, argv, body }) + '\n');

const failure = (config.fail ?? []).find((f) => f.cmd === cmd && (f.nth === undefined || f.nth === earlier + 1));
if (failure) {
  process.stderr.write('gh stub: scripted failure of ' + cmd + '\n');
  process.exit(failure.exit ?? 1);
}

const print = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
if (cmd === 'issue list') {
  print(config.issues ?? []);
} else if (cmd === 'api') {
  // argv[1] is repos/<owner>/<repo>/issues/<number>/comments
  print(config.comments?.[argv[1].split('/').at(-2)] ?? []);
} else if (cmd === 'issue create') {
  print('https://github.com/octo/repo/issues/101\n');
} else if (!['label create', 'issue comment', 'issue close'].includes(cmd)) {
  process.stderr.write('gh stub: unexpected call ' + JSON.stringify(argv) + '\n');
  process.exit(97);
}
`;

const work = mkdtempSync(join(tmpdir(), 'file-issues-test-'));
after(() => rmSync(work, { recursive: true, force: true }));

// `gh` is a shell wrapper that runs the stub with this very node, so the stub
// does not depend on a `node` being on PATH.
const shellQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
const stubBin = join(work, 'bin');
mkdirSync(stubBin);
writeFileSync(join(work, 'gh-stub.mjs'), GH_STUB);
writeFileSync(
  join(stubBin, 'gh'),
  `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(work, 'gh-stub.mjs'))} "$@"\n`,
);
chmodSync(join(stubBin, 'gh'), 0o755);

// --- running the script ------------------------------------------------------

// Runs the script once. `findings` is written as JSON, `findingsRaw` as is;
// with neither, the findings file does not exist. Defaults: a push on main,
// checker-exit 1, close-cleared left to its default.
function run({ findings, findingsRaw, checkerExit = '1', closeCleared, branch, label = LABEL, ref = 'refs/heads/main', event = 'push', gh = {} } = {}) {
  const dir = mkdtempSync(join(work, 'run-'));
  const findingsPath = join(dir, 'findings.json');
  if (findingsRaw !== undefined) writeFileSync(findingsPath, findingsRaw);
  else if (findings !== undefined) writeFileSync(findingsPath, JSON.stringify(findings));
  const log = join(dir, 'gh.log');
  writeFileSync(join(dir, 'gh.json'), JSON.stringify(gh));

  // A fixed environment: nothing of the developer's or the CI run's own
  // GITHUB_* and GH_* leaks in.
  const env = {
    PATH: `${stubBin}${delimiter}${process.env.PATH}`,
    INPUT_FINDINGS: findingsPath,
    INPUT_LABEL: label,
    INPUT_CHECKER_EXIT: checkerExit,
    GH_REPO: REPO,
    GH_TOKEN: 'stub-token',
    RUN_URL,
    GITHUB_REF: ref,
    GITHUB_EVENT_NAME: event,
    GH_STUB_CONFIG: join(dir, 'gh.json'),
    GH_STUB_LOG: log,
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  if (closeCleared !== undefined) env.INPUT_CLOSE_CLEARED = closeCleared;
  if (branch !== undefined) env.INPUT_BRANCH = branch;

  const result = spawnSync(SCRIPT, [], { env, cwd: dir, encoding: 'utf8' });
  if (result.error) throw result.error;
  const calls = existsSync(log)
    ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

// --- fixtures and expected argv ---------------------------------------------

const marker = (key) => `<!-- ci-filer key=${key} -->`;
const finding = (key, extra = {}) => ({ key, title: `Finding ${key}`, body: `Details of ${key}.`, ...extra });
// What the filer writes for a finding: its body, a blank line, the marker line.
const filed = (f) => `${f.body}\n\n${marker(f.key)}`;
// An open issue as the filer would have created it for `f`.
const issue = (number, f, extra = {}) => ({ number, title: f.title, body: filed(f), ...extra });

const BODY_FILE = '<body-file>';
// With a fixed colour and description: without them gh picks a random colour
// and --force would apply it to the existing label on every run.
const labelCreate = ['label', 'create', LABEL, '--force', '--color', 'D93F0B',
  '--description', 'Findings of a CI check, filed by the file-issues action'];
const issueList = ['issue', 'list', '--label', LABEL, '--state', 'open', '--limit', '1000', '--json', 'number,body'];
const readComments = (n) => ['api', `repos/${REPO}/issues/${n}/comments`, '--paginate'];
const create = (f) => ['issue', 'create', '--title', f.title, '--label', LABEL, '--body-file', BODY_FILE];
const comment = (n) => ['issue', 'comment', String(n), '--body-file', BODY_FILE];
const close = (n) => ['issue', 'close', String(n), '--comment', `No longer reported as of ${RUN_URL}.`];

// The argv of every gh call, in order. The body file is a temp path, so it is
// masked here; what was in it is in call.body.
const argvs = (r) => r.calls.map(({ argv }) => argv.map((arg, i) => (argv[i - 1] === '--body-file' ? BODY_FILE : arg)));
const errorLines = (r) => r.stdout.split('\n').filter((line) => line.startsWith('::error::'));

// --- the acceptance cases ----------------------------------------------------

describe('file-issues', () => {
  test('case 1: a new finding with no open issue is filed once, with its title, the label and the marker', () => {
    const f = finding('dep/lodash');
    const r = run({ findings: [f], checkerExit: '1' });
    assert.deepEqual(argvs(r), [labelCreate, issueList, create(f)]);
    assert.equal(r.calls[2].body, 'Details of dep/lodash.\n\n<!-- ci-filer key=dep/lodash -->');
    assert.equal(r.status, 1);
  });

  test('case 2: an open issue whose latest marked comment equals the body gets no create and no comment', () => {
    const f = finding('k');
    const gh = {
      issues: [issue(7, { ...f, body: 'First report.' })],
      comments: {
        7: [
          { id: 1, body: filed({ ...f, body: 'Second report.' }) },
          { id: 2, body: 'A reply from a person.' },
          { id: 3, body: filed(f) },
          { id: 4, body: 'Another reply, after the latest report.' },
        ],
      },
    };
    const r = run({ findings: [f], gh });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7)]);
    assert.match(r.stdout, /already reported, unchanged: #7/);
    assert.equal(r.status, 1);
  });

  test('case 2: with no marked comment, an issue body equal to the body gets no create and no comment', () => {
    const f = finding('k');
    const gh = { issues: [issue(7, f)], comments: { 7: [{ id: 1, body: 'A reply from a person.' }] } };
    const r = run({ findings: [f], gh });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7)]);
    assert.equal(r.status, 1);
  });

  test('case 3: a body that differs from the latest marked comment gets exactly one comment, with the marker', () => {
    const f = finding('k', { body: 'Third report.' });
    const gh = {
      issues: [issue(7, { ...f, body: 'First report.' })],
      comments: { 7: [{ id: 1, body: filed({ ...f, body: 'Second report.' }) }] },
    };
    const r = run({ findings: [f], gh });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7), comment(7)]);
    assert.equal(r.calls[3].body, 'Third report.\n\n<!-- ci-filer key=k -->');
    assert.equal(r.status, 1);
  });

  test('case 3: with no marked comment, a body that differs from the issue body gets one comment', () => {
    const f = finding('k', { body: 'Second report.' });
    const gh = { issues: [issue(7, { ...f, body: 'First report.' })] };
    const r = run({ findings: [f], gh });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7), comment(7)]);
    assert.equal(r.calls[3].body, 'Second report.\n\n<!-- ci-filer key=k -->');
    assert.equal(r.status, 1);
  });

  test('case 3: a body equal to the issue body but not to the latest marked comment gets one comment', () => {
    // The finding went A, B, A: the text last reported is B, so A is news again.
    const f = finding('k', { body: 'Report A.' });
    const gh = {
      issues: [issue(7, f)],
      comments: { 7: [{ id: 1, body: filed({ ...f, body: 'Report B.' }) }] },
    };
    const r = run({ findings: [f], gh });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7), comment(7)]);
    assert.equal(r.status, 1);
  });

  test('case 4: an open issue with the key but a different title gets no create', () => {
    const f = finding('k', { title: 'The title the checker uses today' });
    const gh = { issues: [issue(7, f, { title: 'Retitled by a person' })] };
    const r = run({ findings: [f], gh });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7)]);
    assert.equal(r.status, 1);
  });

  describe('case 5: closing the issue of a finding that cleared', () => {
    const still = finding('still-there');
    const gone = finding('gone');
    const gh = () => ({ issues: [issue(3, still), issue(9, gone)] });

    test('checker-exit 1: the marked issue whose key is absent is closed, with the run URL', () => {
      const r = run({ findings: [still], checkerExit: '1', gh: gh() });
      assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(3), close(9)]);
      assert.deepEqual(r.calls[3].argv.slice(-2), ['--comment', 'No longer reported as of https://github.com/octo/repo/actions/runs/42.']);
      assert.equal(r.status, 1);
    });

    test('checker-exit 0 and no findings: the marked issue is closed', () => {
      const r = run({ findings: [], checkerExit: '0', gh: { issues: [issue(9, gone)] } });
      assert.deepEqual(argvs(r), [labelCreate, issueList, close(9)]);
      assert.equal(r.status, 0);
    });

    test('checker-exit 2: nothing is closed', () => {
      const r = run({ findings: [still], checkerExit: '2', gh: gh() });
      assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(3)]);
      assert.equal(r.status, 2);
    });

    test('close-cleared false: nothing is closed', () => {
      const r = run({ findings: [still], checkerExit: '1', closeCleared: 'false', gh: gh() });
      assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(3)]);
      assert.equal(r.status, 1);
    });
  });

  test('case 6: an open issue under the label with no marker is never closed', () => {
    const gh = {
      issues: [
        { number: 5, title: 'Filed by a person', body: 'No marker in here.' },
        { number: 6, title: 'Empty body', body: '' },
        // A marker counts only as a whole line.
        { number: 8, title: 'Quotes a marker', body: 'The filer writes `<!-- ci-filer key=gone -->` at the end.' },
      ],
    };
    for (const checkerExit of ['0', '1']) {
      const r = run({ findings: [], checkerExit, gh });
      assert.deepEqual(argvs(r), [labelCreate, issueList]);
      assert.equal(r.status, Number(checkerExit));
    }
  });

  describe('case 7: a failing gh call exits 2, also when checker-exit is 0', () => {
    // One run that makes all six kinds of call: `fresh` is filed, `changed`
    // gets a comment on #4, and #9 is closed.
    const fresh = finding('fresh');
    const changed = finding('changed');
    const gh = (fail) => ({
      issues: [issue(4, { ...changed, body: 'Old details.' }), issue(9, finding('gone'))],
      fail,
    });
    const every = [labelCreate, issueList, create(fresh), readComments(4), comment(4), close(9)];

    for (const checkerExit of ['0', '1']) {
      test(`baseline: with no failure the run makes all six calls and exits ${checkerExit}`, () => {
        const r = run({ findings: [fresh, changed], checkerExit, gh: gh([]) });
        assert.deepEqual(argvs(r), every);
        assert.deepEqual(errorLines(r), []);
        assert.equal(r.status, Number(checkerExit));
      });
    }

    const failures = [
      // The label may exist already, so the run carries on.
      { cmd: 'label create', calls: every, error: /^::error::gh label create failed \(exit 1\).*ci-report/ },
      // No list, nothing to dedupe against: nothing is created, commented on or closed.
      { cmd: 'issue list', calls: [labelCreate, issueList], error: /^::error::gh issue list failed \(exit 1\).*nothing was filed/ },
      // Whether #4 changed is unknown: no comment on it, the rest carries on.
      { cmd: 'api', calls: [labelCreate, issueList, create(fresh), readComments(4), close(9)], error: /^::error::gh api failed \(exit 1\).*comments of #4/ },
      { cmd: 'issue create', calls: every, error: /^::error::gh issue create failed \(exit 1\).*Finding fresh/ },
      { cmd: 'issue comment', calls: every, error: /^::error::gh issue comment failed \(exit 1\).*#4/ },
      { cmd: 'issue close', calls: every, error: /^::error::gh issue close failed \(exit 1\).*#9/ },
    ];
    for (const { cmd, calls, error } of failures) {
      for (const checkerExit of ['0', '1']) {
        test(`'gh ${cmd}' fails with checker-exit ${checkerExit}: exit 2 and its own ::error:: line`, () => {
          const r = run({ findings: [fresh, changed], checkerExit, gh: gh([{ cmd }]) });
          assert.deepEqual(argvs(r), calls);
          assert.equal(errorLines(r).length, 1, r.stdout);
          assert.match(errorLines(r)[0], error);
          assert.equal(r.status, 2);
        });
      }
    }

    test('a failed create does not silence the findings after it', () => {
      const first = finding('first');
      const second = finding('second');
      const r = run({ findings: [first, second], checkerExit: '0', gh: { fail: [{ cmd: 'issue create', nth: 1 }] } });
      assert.deepEqual(argvs(r), [labelCreate, issueList, create(first), create(second)]);
      assert.equal(errorLines(r).length, 1, r.stdout);
      assert.match(errorLines(r)[0], /gh issue create failed.*Finding first/);
      assert.match(r.stdout, /^filed: Finding second$/m);
      assert.equal(r.status, 2);
    });

    test('an issue list that is not JSON counts as a failed list: nothing is filed, exit 2', () => {
      const r = run({ findings: [fresh], checkerExit: '0', gh: { issues: '<html>502</html>' } });
      assert.deepEqual(argvs(r), [labelCreate, issueList]);
      assert.equal(errorLines(r).length, 1, r.stdout);
      assert.equal(r.status, 2);
    });

    test('comments that are not JSON count as a failed read: no comment, exit 2', () => {
      const r = run({
        findings: [changed],
        checkerExit: '0',
        closeCleared: 'false',
        gh: { issues: [issue(4, { ...changed, body: 'Old details.' })], comments: { 4: '<html>502</html>' } },
      });
      assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(4)]);
      assert.equal(errorLines(r).length, 1, r.stdout);
      assert.equal(r.status, 2);
    });
  });

  test('case 8: checker-exit 0 with one finding and no open issue files it and exits 0', () => {
    const f = finding('baselined-advisory');
    const r = run({ findings: [f], checkerExit: '0' });
    assert.deepEqual(argvs(r), [labelCreate, issueList, create(f)]);
    assert.equal(r.calls[2].body, filed(f));
    assert.equal(r.status, 0);
  });

  describe('case 9: the write guard', () => {
    const a = finding('a');
    const b = finding('b');
    const gh = { issues: [issue(3, { ...a, body: 'Old details.' }), issue(9, finding('gone'))] };

    const blocked = [
      { name: 'a pull_request event on main', event: 'pull_request', ref: 'refs/heads/main' },
      { name: 'a push to another branch', event: 'push', ref: 'refs/heads/other' },
      { name: 'a pull_request merge ref', event: 'pull_request', ref: 'refs/pull/12/merge' },
      { name: 'a merge_group run', event: 'merge_group', ref: 'refs/heads/gh-readonly-queue/main/pr-12-abc' },
    ];
    for (const { name, event, ref } of blocked) {
      for (const checkerExit of ['0', '1', '2']) {
        test(`${name}, checker-exit ${checkerExit}: no gh invocation, exit ${checkerExit}`, () => {
          const r = run({ findings: [a, b], checkerExit, event, ref, gh });
          assert.deepEqual(r.calls, []);
          assert.match(r.stdout, /^would file: Finding a$/m);
          assert.match(r.stdout, /^would file: Finding b$/m);
          assert.equal(r.status, Number(checkerExit));
        });
      }
    }

    for (const event of ['push', 'schedule', 'workflow_dispatch']) {
      test(`a ${event} event on main writes`, () => {
        const f = finding('new');
        const r = run({ findings: [f], event, ref: 'refs/heads/main' });
        assert.deepEqual(argvs(r), [labelCreate, issueList, create(f)]);
        assert.equal(r.status, 1);
      });
    }

    test('branch: master makes a push to master write', () => {
      const f = finding('new');
      const r = run({ findings: [f], branch: 'master', ref: 'refs/heads/master' });
      assert.deepEqual(argvs(r), [labelCreate, issueList, create(f)]);
      assert.equal(r.status, 1);
    });

    test('branch: master makes a push to main only report', () => {
      const r = run({ findings: [a], branch: 'master', ref: 'refs/heads/main', gh });
      assert.deepEqual(r.calls, []);
      assert.match(r.stdout, /refs\/heads\/master/);
      assert.match(r.stdout, /^would file: Finding a$/m);
      assert.equal(r.status, 1);
    });

    test('an empty branch input falls back to main', () => {
      const f = finding('new');
      const r = run({ findings: [f], branch: '', ref: 'refs/heads/main' });
      assert.deepEqual(argvs(r), [labelCreate, issueList, create(f)]);
    });
  });

  describe('case 10: invalid input exits 2 with no gh invocation', () => {
    const ok = finding('ok');
    const invalid = [
      { name: 'findings is an object, not an array', opts: { findings: { key: 'a', title: 't', body: 'b' } } },
      { name: 'findings is not JSON', opts: { findingsRaw: '[{"key": "a", ' } },
      { name: 'the findings file is empty', opts: { findingsRaw: '' } },
      { name: 'the findings file does not exist', opts: {} },
      { name: 'the findings file holds two JSON values', opts: { findingsRaw: '[] []' } },
      { name: 'a finding is not an object', opts: { findings: [ok, 'a string'] } },
      { name: 'a finding has no key', opts: { findings: [{ title: 't', body: 'b' }] } },
      { name: 'a finding has no title', opts: { findings: [{ key: 'a', body: 'b' }] } },
      { name: 'a finding has no body', opts: { findings: [ok, { key: 'a', title: 't' }] } },
      { name: 'a finding has an empty body', opts: { findings: [{ key: 'a', title: 't', body: '' }] } },
      { name: 'a finding has a title that is not a string', opts: { findings: [{ key: 'a', title: 7, body: 'b' }] } },
      { name: 'two findings share a key', opts: { findings: [finding('same'), ok, finding('same')] } },
      { name: 'a key holds a space', opts: { findings: [finding('has space')] } },
      { name: 'a key ends in a newline', opts: { findings: [finding('ok\n')] } },
      { name: 'checker-exit is 3', opts: { findings: [ok], checkerExit: '3' } },
      { name: 'checker-exit is empty', opts: { findings: [ok], checkerExit: '' } },
      { name: 'the label is empty', opts: { findings: [ok], label: '' } },
      { name: 'close-cleared is neither true nor false', opts: { findings: [ok], closeCleared: 'yes' } },
    ];
    for (const { name, opts } of invalid) {
      test(name, () => {
        const r = run({ checkerExit: '0', gh: { issues: [issue(9, finding('gone'))] }, ...opts });
        assert.deepEqual(r.calls, []);
        assert.ok(errorLines(r).length >= 1, r.stdout);
        assert.equal(r.status, 2);
      });
    }

    test('invalid input exits 2 on a pull request too', () => {
      const r = run({ findings: [finding('has space')], checkerExit: '0', event: 'pull_request' });
      assert.deepEqual(r.calls, []);
      assert.equal(r.status, 2);
    });
  });

  // --- beyond the ten cases --------------------------------------------------

  // Whatever whitespace a body ends in, the filer has to recognise what it
  // wrote itself on the next run.
  const endings = [
    { name: 'a trailing newline', ending: '\n' },
    { name: 'no trailing newline', ending: '' },
    { name: 'blank lines, spaces and a tab at the end', ending: '\n\n  \n\t\n' },
  ];
  for (const { name, ending } of endings) {
    test(`a multi-line body with ${name} round-trips as unchanged, as issue body and as comment`, () => {
      const text = 'First line.\n\n- an item with `code`, "quotes" and $HOME\n- a second, with a \\n that is not a newline\n\n    indented';
      const f = finding('multi', { body: text + ending });

      const first = run({ findings: [f] });
      assert.deepEqual(argvs(first), [labelCreate, issueList, create(f)]);
      const issueBody = first.calls[2].body;
      assert.equal(issueBody, `${text}\n\n${marker('multi')}`);

      // The issue now holds exactly what the filer wrote.
      const stored = { number: 12, title: f.title, body: issueBody };
      const second = run({ findings: [f], gh: { issues: [stored] } });
      assert.deepEqual(argvs(second), [labelCreate, issueList, readComments(12)]);
      assert.match(second.stdout, /already reported, unchanged: #12/);

      // The text changes: one comment. That comment then round-trips too.
      const g = { ...f, body: `${text}\nOne more line.${ending}` };
      const third = run({ findings: [g], gh: { issues: [stored] } });
      assert.deepEqual(argvs(third), [labelCreate, issueList, readComments(12), comment(12)]);
      assert.equal(third.calls[3].body, `${text}\nOne more line.\n\n${marker('multi')}`);
      const fourth = run({ findings: [g], gh: { issues: [stored], comments: { 12: [{ id: 1, body: third.calls[3].body }] } } });
      assert.deepEqual(argvs(fourth), [labelCreate, issueList, readComments(12)]);
    });
  }

  test('a stored body re-saved with CRLF line endings and a trailing newline compares as unchanged', () => {
    const f = finding('k', { body: 'Line one.\nLine two.' });
    const gh = { issues: [issue(7, f, { body: `${filed(f).replaceAll('\n', '\r\n')}\r\n` })] };
    const r = run({ findings: [f], gh });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7)]);
  });

  test('a key matches as a whole: key a is not the issue of key a/b or of key ab', () => {
    const a = finding('a');
    const gh = { issues: [issue(1, finding('a/b')), issue(2, finding('ab'))] };
    const r = run({ findings: [a], gh });
    // a is filed as new, and the two other keys are seen as their own, cleared findings.
    assert.deepEqual(argvs(r), [labelCreate, issueList, create(a), close(1), close(2)]);
    assert.equal(r.calls[2].body, filed(a));
    assert.equal(r.status, 1);
  });

  test('two open issues with the same key: the lowest-numbered one is used, with a ::warning::', () => {
    const f = finding('k', { body: 'New details.' });
    const old = { ...f, body: 'Old details.' };
    const r = run({ findings: [f], gh: { issues: [issue(9, old), issue(7, old)] } });
    // #9 is not closed either: its key is still reported.
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7), comment(7)]);
    assert.match(r.stdout, /^::warning::.*#7 #9.*#7$/m);
    assert.equal(r.status, 1);
  });

  test('comments that gh prints as one array per page are read as one list', () => {
    const f = finding('k');
    const pages =
      JSON.stringify([{ id: 1, body: filed({ ...f, body: 'Older report.' }) }]) + JSON.stringify([{ id: 2, body: filed(f) }]);
    const r = run({ findings: [f], gh: { issues: [issue(7, { ...f, body: 'First report.' })], comments: { 7: pages } } });
    assert.deepEqual(argvs(r), [labelCreate, issueList, readComments(7)]);
  });

  test('an issue list at the 1000 limit gets a ::warning::', () => {
    const f = finding('new');
    const issues = Array.from({ length: 1000 }, (_, i) => ({ number: i + 1, title: 'By a person', body: 'No marker.' }));
    const r = run({ findings: [f], gh: { issues } });
    assert.deepEqual(argvs(r), [labelCreate, issueList, create(f)]);
    assert.match(r.stdout, /^::warning::.*1000/m);
    assert.equal(r.status, 1);
  });

  test('a newline in a title cannot start a log line of its own', () => {
    const f = finding('k', { title: 'Finding\n::error::injected' });
    const r = run({ findings: [f], checkerExit: '0', event: 'pull_request' });
    assert.match(r.stdout, /^would file: Finding ::error::injected$/m);
    assert.deepEqual(errorLines(r), []);
    assert.equal(r.status, 0);
  });
});

describe('file-issues action.yml', () => {
  const action = readFileSync(ACTION, 'utf8');

  test('runs the script from the action path, with no expression in the run text', () => {
    const at = action.indexOf('      run:');
    assert.notEqual(at, -1);
    const runText = action.slice(at);
    assert.match(runText, /^\s+"\$\{GITHUB_ACTION_PATH\}\/file-issues\.sh"$/m);
    assert.doesNotMatch(runText, /\$\{\{/);
  });

  test('passes every input and the run context to the script through env', () => {
    for (const line of [
      'INPUT_FINDINGS: ${{ inputs.findings }}',
      'INPUT_LABEL: ${{ inputs.label }}',
      'INPUT_CHECKER_EXIT: ${{ inputs.checker-exit }}',
      'INPUT_CLOSE_CLEARED: ${{ inputs.close-cleared }}',
      'INPUT_BRANCH: ${{ inputs.branch }}',
      'GH_TOKEN: ${{ inputs.github-token }}',
      'GH_REPO: ${{ github.repository }}',
      'RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
    ]) {
      assert.ok(action.includes(`        ${line}\n`), `missing from env: ${line}`);
    }
  });

  test('the script is executable', () => {
    assert.notEqual(statSync(SCRIPT).mode & 0o111, 0);
  });
});
