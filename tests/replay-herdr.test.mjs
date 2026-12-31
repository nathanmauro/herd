// Golden record/replay tests for the Herdr backend: herd runs against recorded hc, herdr-app,
// protect and lineage hook answers, and both what it prints and every call it makes must match
// the goldens in fixtures/replay/. They were recorded before the backend extraction, so a
// change in Herdr behavior shows up here. UPDATE_GOLDEN=1 rewrites them (only on purpose).
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { call, replayHome, runHerd } from './fixtures/replay-env.mjs';

const GOLDEN = fileURLToPath(new URL('./fixtures/replay/', import.meta.url));
const SESSION = 'aaaaaaaa-1111-4222-8333-444444444444';
const PID = 999991;

const WINDOW = {
  spaces: [
    {
      id: 'sp1',
      name: 'atlas',
      folder: '/fixture/atlas',
      tabs: [
        {
          id: 'tab1',
          name: 'build',
          terminals: [{ terminal: 't1', pane: 'p1', app: 'claude-code', status: 'working' }],
        },
        {
          id: 'tab2',
          name: 'review',
          terminals: [{ terminal: 't2', pane: 'p2', app: 'claude-code', status: 'idle' }],
        },
        {
          id: 'tab3',
          name: 'shell',
          terminals: [{ terminal: 't3', pane: 'p3', app: null, status: null }],
        },
      ],
    },
  ],
};

const TERMINALS = {
  terminals: [
    { address: 't1', agent: 'claude-code' },
    { address: 't2', agent: 'zsh' },
    { address: 't3', agent: 'zsh' },
  ],
};

const LAUNCH = ['/bin/zsh', '-lic', '"$@"; exec "$0" -li', '/bin/zsh', 'claude', '--model', 'opus'];

const DETAIL = {
  t1: {
    address: 't1',
    state: 'live',
    argv: LAUNCH,
    foreground: { pid: PID, argv: ['claude', '--model', 'opus'], cwd: '/fixture/atlas' },
    labels: { 'herdr.space': 'sp1', where: 'atlas: build' },
  },
  t2: {
    address: 't2',
    state: 'live',
    argv: LAUNCH,
    foreground: { pid: 999992, argv: ['-zsh'], cwd: '/fixture/atlas' },
    labels: { 'herdr.space': 'sp1' },
  },
  t3: {
    address: 't3',
    state: 'live',
    argv: ['/bin/zsh', '-li'],
    foreground: { pid: 999993, argv: ['-zsh'], cwd: '/fixture/atlas' },
    labels: { 'herdr.space': 'sp1' },
  },
};

function fixture() {
  const calls = [
    call('hc', ['ls', '--json'], TERMINALS),
    call('hc', ['ls', '--all', '--json'], TERMINALS),
    call('herdr-app', ['ls'], WINDOW),
    call('herdr-app', ['status'], { tab: 'tab1' }),
    call('lineage-hook', ['terminals', '--json'], {}),
    call('protect-hook', [], { phase: 'off' }),
    call('hc', ['read', 't1'], 'line one\nline two\n❯ \n'),
    call('herdr-app', ['do', 'agent.focus', '{"terminal":"t1"}'], {}),
  ];

  for (const [address, detail] of Object.entries(DETAIL)) {
    calls.push(call('hc', ['get', address, '--json'], detail));
  }

  return { calls };
}

// The Claude session t1 runs: its pid record and a transcript with one exchange.
function seedSession(home) {
  const sessions = join(home, '.claude/sessions');
  const project = join(home, '.claude/projects/-fixture-atlas');

  mkdirSync(sessions, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(sessions, `${PID}.json`),
    JSON.stringify({ pid: PID, sessionId: SESSION, cwd: '/fixture/atlas', name: 'build' })
  );

  const rows = [
    {
      parentUuid: null,
      type: 'user',
      sessionId: SESSION,
      timestamp: '2026-11-30T10:00:00.000Z',
      message: { role: 'user', content: 'run the tests' },
    },
    {
      parentUuid: 'u1',
      type: 'assistant',
      sessionId: SESSION,
      timestamp: '2026-11-30T10:01:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'All 117 pass.' }] },
    },
  ];

  writeFileSync(
    join(project, `${SESSION}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  );
}

// Paths and clocks that differ per run.
function normalized(text, home) {
  return text
    .split(home)
    .join('<HOME>')
    .replace(/\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d(\.\d+)?Z/g, '<TS>')
    .replace(/\b\d+(m|h|d) ago\b/g, '<AGE> ago')
    .replace(/· \d+(m|h|d)\b/g, '· <AGE>');
}

// search-feed reads terminals with concurrent `hc get` calls, so each run of them is sorted.
function steadyOrder(calls) {
  const out = [];
  let run = [];
  const isGet = (c) => c[0] === 'hc' && c[1] === 'get';

  const flush = () => {
    out.push(...run.sort());
    run = [];
  };

  for (const c of calls.map((x) => JSON.stringify(x))) {
    if (isGet(JSON.parse(c))) {
      run.push(c);
      continue;
    }

    flush();
    out.push(c);
  }

  flush();

  return out;
}

function transcriptOf(result, home) {
  const calls = steadyOrder(result.calls).join('\n');

  return normalized(
    `status: ${result.status}\n--- stdout\n${result.stdout}--- calls\n${calls}\n`,
    home
  );
}

function golden(name, actual) {
  const file = join(GOLDEN, `herdr-${name}.txt`);

  if (process.env.UPDATE_GOLDEN === '1') {
    mkdirSync(GOLDEN, { recursive: true });
    writeFileSync(file, actual);

    return;
  }

  assert.equal(actual, readFileSync(file, 'utf8'), `golden ${name} differs`);
}

const CASES = [
  ['ls', ['ls', '--fresh']],
  ['ls-json', ['ls', '--json', '--fresh']],
  ['ls-all', ['--all', '--fresh']],
  ['last', ['last', 't1']],
  ['read', ['read', 't1', '2']],
  ['focus', ['focus', 't1']],
  ['away-dry', ['away', 't3', '--dry']],
  ['close-dry', ['close', 't3', '--dry']],
  ['tidy', ['tidy']],
  ['snapshot', ['snapshot']],
];

for (const [name, argv] of CASES) {
  test(`herdr replay: herd ${argv.join(' ')}`, (t) => {
    const env = replayHome(t);

    seedSession(env.home);
    golden(name, transcriptOf(runHerd(env, argv, fixture(), { HC_TERMINAL_ID: 't99' }), env.home));
  });
}

test('herdr replay: snapshot then restore (dry, --force, --apply)', (t) => {
  const env = replayHome(t);
  const extra = { HC_TERMINAL_ID: 't99' };
  const recorded = fixture();

  recorded.calls.push(
    call('herdr-app', ['do', 'tab.new', JSON.stringify(restoreArgs())], { terminal: 't9' })
  );
  seedSession(env.home);
  runHerd(env, ['snapshot'], recorded, extra);

  const dry = runHerd(env, ['restore'], recorded, extra);
  const forced = runHerd(env, ['restore', '--force'], recorded, extra);
  const applied = runHerd(
    env,
    ['restore', '--apply', '--force', SESSION.slice(0, 8)],
    recorded,
    extra
  );

  golden('restore-dry', transcriptOf(dry, env.home));
  golden('restore-force', transcriptOf(forced, env.home));
  golden('restore-apply', transcriptOf(applied, env.home));
});

function restoreArgs() {
  return {
    name: 'build',
    folder: '/fixture/atlas',
    argv: ['claude', '--model', 'opus', '--resume', SESSION],
    focus: false,
    space: 'sp1',
  };
}

test('Herdr sends refuse names and missing or mismatched terminals before typing', (t) => {
  const env = replayHome(t);
  const recorded = fixture();

  recorded.calls.push(
    call('hc', ['get', 'build', '--json'], DETAIL.t1),
    call('hc', ['get', 't6', '--json'], DETAIL.t1),
    {
      ...call('hc', ['get', 't8', '--json'], '', 3),
      stderr: JSON.stringify({ error: { kind: 'not_found', message: 'no terminal' } }),
    }
  );

  for (const target of ['build', 't6', 't8', 't9']) {
    const out = runHerd(env, ['send', target, '--', 'hello'], recorded);

    assert.ok(out.status, out.stdout);
    assert.match(out.stdout, /nothing was typed/);
    assert.ok(!out.calls.some(([, command]) => command === 'send'), target);
  }
});

test('Herdr verifies slash addresses and never trusts a remote pid as local', (t) => {
  const env = replayHome(t);
  const remote = 'machine/t1';
  const recorded = fixture();

  seedSession(env.home);
  recorded.calls.push(
    call('hc', ['get', 'feat/login', '--json'], { ...DETAIL.t1, address: 'feat/login' }),
    call('hc', ['get', 'other/t1', '--json'], DETAIL.t1),
    {
      ...call('hc', ['get', 'missing/t7', '--json'], '', 3),
      stderr: JSON.stringify({ error: { kind: 'not_found', message: 'no terminal' } }),
    },
    call('hc', ['get', remote, '--json'], { ...DETAIL.t1, address: remote }),
    call('hc', ['send', '--json', '--', remote, 'hello'], {})
  );

  for (const target of ['feat/login', 'other/t1', 'missing/t7']) {
    const out = runHerd(env, ['send', target, '--', 'hello'], recorded);

    assert.match(out.stdout, /cannot verify.*nothing was typed/, target);
    assert.ok(!out.calls.some(([, op]) => op === 'send'), target);
  }

  const guarded = runHerd(env, ['send', '--expect-session', SESSION, remote, 'hi'], recorded);

  assert.match(guarded.stdout, /no session herd can read/);
  assert.ok(!guarded.calls.some(([, op]) => op === 'send'));

  const sent = runHerd(env, ['send', remote, '--', 'hello'], recorded);

  assert.equal(sent.status, 0, sent.stdout);
  assert.deepEqual(sent.calls[0], ['hc', 'get', remote, '--json']);
  assert.deepEqual(sent.calls.at(-1), ['hc', 'send', '--json', '--', remote, 'hello']);
});

test('a remote send cannot take a receipt from a matching local pid', (t) => {
  const env = replayHome(t);
  const address = 'machine/t1';
  const calls = [
    call('hc', ['get', address, '--json'], { ...DETAIL.t1, address }),
    call('hc', ['send', '--json', '--', address, 'run the tests'], {}),
  ];

  seedSession(env.home);
  const sent = runHerd(env, ['send', address, 'run the tests'], { calls });

  assert.equal(sent.status, 0, sent.stdout);
  const path = join(env.home, '.claude/projects/-fixture-atlas', SESSION + '.jsonl');
  const local = {
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'run the tests' },
  };

  appendFileSync(path, JSON.stringify(local) + '\n');
  const log = runHerd(env, ['sends', '--all', '--json'], { calls });
  const [row] = JSON.parse(log.stdout);

  assert.equal(row.state, 'sent');
  assert.equal(row.transcript, null);
});

test('a held slash address must still match before delivery', (t) => {
  const env = replayHome(t);
  const dir = join(env.home, '.local/state/herd');
  const row = {
    event: 'send',
    id: 's1',
    target: 'machine/t1',
    state: 'held',
    at: new Date().toISOString(),
  };

  mkdirSync(join(dir, 'texts'), { recursive: true });
  writeFileSync(join(dir, 'sends.jsonl'), JSON.stringify(row) + '\n');
  writeFileSync(join(dir, 'texts/s1.txt'), 'hello');
  const calls = [call('hc', ['get', row.target, '--json'], DETAIL.t1)];
  const out = runHerd(env, ['sends', '--deliver-held', '--once'], { calls });

  assert.match(out.stdout, /s1  refused/);
  assert.ok(!out.calls.some(([, op]) => op === 'send'));
  const log = readFileSync(join(dir, 'sends.jsonl'), 'utf8').trim().split('\n');

  assert.equal(JSON.parse(log.at(-1)).refused, true);
});
