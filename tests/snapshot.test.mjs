import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync as mkdirp, rmSync, writeFileSync as write } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { liveClaudeSessions } from '../src/liveness.mjs';
import {
  heldSessions,
  restoreCommand,
  snapshotLines,
  relaunchEnv,
  relaunchFlags,
  restorePlan,
  resumeArgvOf,
  shellQuote,
  snapshotOf,
  stepCommand,
} from '../src/snapshot.mjs';

const ID = 'f0000000-0000-4000-8000-000000000000';
const PROMPT = 'FIRST, before anything else:\nresume the handoff below.';

test('a context-guard successor keeps its flags and loses its session id and prompt', () => {
  const argv = [
    '/bin/zsh',
    '-lic',
    '"$@"; exec "$0" -li',
    '/bin/zsh',
    'env',
    `CONTEXT_GUARD_SUCCESSOR=${ID}`,
    'claude',
    '--remote-control',
    'AS: Agentic SDK slice 1',
    '--session-id',
    ID,
    PROMPT,
  ];

  assert.deepEqual(relaunchFlags(argv, 'claude'), ['--remote-control', 'AS: Agentic SDK slice 1']);
});

test('claude flags with values survive; an old resume target and a bare prompt do not', () => {
  const argv = [
    'claude',
    '--dangerously-skip-permissions',
    '--model',
    'claude-opus-5-5',
    '--effort',
    'high',
    '--name',
    'Bosun brain',
    '--resume',
    ID,
    'do the thing',
  ];

  assert.deepEqual(relaunchFlags(argv, 'claude'), [
    '--dangerously-skip-permissions',
    '--model',
    'claude-opus-5-5',
    '--effort',
    'high',
    '--name',
    'Bosun brain',
  ]);
});

test('--remote-control before a prompt takes no name', () => {
  assert.deepEqual(relaunchFlags(['claude', '--remote-control', PROMPT], 'claude'), [
    '--remote-control',
  ]);
});

test('agy drops its first prompt; codex drops its subcommand and the old thread', () => {
  const agy = ['agy', '--dangerously-skip-permissions', '--model', 'neon', '-i', PROMPT];
  const codex = ['codex', 'resume', ID, '-m', 'gpt-5', '--full-auto'];

  assert.deepEqual(relaunchFlags(agy, 'antigravity'), [
    '--dangerously-skip-permissions',
    '--model',
    'neon',
  ]);
  assert.deepEqual(relaunchFlags(codex, 'codex'), ['-m', 'gpt-5', '--full-auto']);
});

test('a launch argv for another agent carries nothing over', () => {
  assert.deepEqual(relaunchFlags(['codex', '--full-auto'], 'claude'), []);
});

test('resume argv per program', () => {
  assert.deepEqual(resumeArgvOf('claude', ID, ['--model', 'm']), [
    'claude',
    '--model',
    'm',
    '--resume',
    ID,
  ]);
  assert.deepEqual(resumeArgvOf('codex', ID, ['-m', 'x']), ['codex', 'resume', ID, '-m', 'x']);
  assert.deepEqual(resumeArgvOf('antigravity', ID), ['agy', `--conversation=${ID}`]);
});

const SPACES = [
  {
    id: 'sp1',
    name: 'employment',
    folder: '/p/employment',
    tabs: [{ id: 'tb1' }, { id: 'tb2' }, { id: 'tb3' }],
  },
];

const row = (address, extra) => ({
  address,
  space: 'employment',
  tab: `tab ${address}`,
  tabId: 'tb1',
  program: 'claude',
  session: `${address}-session`,
  status: 'idle',
  superseded: false,
  at: 1,
  ...extra,
});

test('snapshot keeps sessions with an id, leaves out replaced ones, records cwd and space', () => {
  const rows = [row('t1'), row('t2', { superseded: true }), row('t3', { session: null })];
  const detailOf = () => ({
    detail: { foreground: { argv: ['claude', '--model', 'm', 'hi there'], cwd: '/elsewhere' } },
    session: { id: 't1-session', cwd: '/p/employment/sub' },
  });

  const snap = snapshotOf(rows, SPACES, detailOf);

  assert.equal(snap.entries.length, 1);
  assert.deepEqual(snap.entries[0].argv, ['claude', '--model', 'm', '--resume', 't1-session']);
  assert.equal(snap.entries[0].cwd, '/p/employment/sub');
  assert.equal(snap.entries[0].spaceId, 'sp1');
  assert.deepEqual(
    snap.skipped.map((s) => s.why),
    ['replaced by a newer generation', 'no session id']
  );
});

const entry = (session, extra) => ({
  address: 'tx',
  space: 'employment',
  spaceId: 'sp1',
  spaceFolder: '/p/employment',
  tab: `tab ${session}`,
  program: 'claude',
  session,
  cwd: '/p/employment',
  argv: ['claude', '--resume', session],
  ...extra,
});

test('restore skips live sessions and finds a space by name when its id changed', () => {
  const spaces = [{ id: 'sp9', name: 'employment' }];
  const plan = restorePlan([entry('a'), entry('b')], spaces, new Set(['a']));

  assert.deepEqual(
    plan.skipped.map((s) => s.entry.session),
    ['a']
  );
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].command, 'tab.new');
  assert.equal(plan.steps[0].args.space, 'sp9');
  assert.equal(plan.steps[0].args.focus, false);
});

test('--force restores a live session; a selection keeps only what it names', () => {
  const plan = restorePlan([entry('abc123-1'), entry('def456-2')], SPACES, new Set(['abc123-1']), {
    only: ['abc123'],
    force: true,
  });

  assert.deepEqual(
    plan.steps.map((s) => s.entry.session),
    ['abc123-1']
  );
});

test('a missing space is made once, with the first session in it when the folders agree', () => {
  const e1 = entry('a', { spaceId: 'gone', space: 'lab', spaceFolder: '/p/lab', cwd: '/p/lab' });
  const e2 = entry('b', { spaceId: 'gone', space: 'lab', spaceFolder: '/p/lab', cwd: '/p/lab/x' });
  const plan = restorePlan([e1, e2], SPACES, new Set());

  assert.deepEqual(
    plan.steps.map((s) => s.command),
    ['space.new', 'tab.new']
  );
  assert.equal(plan.steps[0].args.tab, 'tab a');
  assert.equal(plan.steps[1].spaceName, 'lab');
});

test('a missing space whose folder differs from the session cwd gets an empty space first', () => {
  const e = entry('a', { spaceId: 'gone', space: 'lab', spaceFolder: '/p/lab', cwd: '/p/lab/x' });
  const plan = restorePlan([e], SPACES, new Set());

  assert.deepEqual(
    plan.steps.map((s) => [s.command, s.entry?.session ?? null]),
    [
      ['space.new', null],
      ['tab.new', 'a'],
    ]
  );
});

test('the printed command pastes into a shell as one argument', () => {
  const step = { command: 'tab.new', args: { name: "Robin's tab", argv: ['claude'] } };

  assert.equal(
    stepCommand(step),
    `herdr-app do tab.new '{"name":"Robin'\\''s tab","argv":["claude"]}'`
  );
  assert.equal(shellQuote('/p/plain-path'), '/p/plain-path');
});

test('unknown flags are dropped, so a short prompt after one is never resent', () => {
  const argv = ['claude', '--bare', 'delete the old migrations', '--worktree', 'x', '--model', 'm'];

  assert.deepEqual(relaunchFlags(argv, 'claude'), ['--model', 'm']);
});

test("a second account's sessions resume with its config dir, not the guard's successor id", () => {
  const home = process.env.HOME;
  const argv = [
    'env',
    `CONTEXT_GUARD_SUCCESSOR=${ID}`,
    `CLAUDE_CODE_REMOTE_MEMORY_DIR=${home}/.claude`,
    'claude',
    '--model',
    'opus',
  ];
  const path = `${home}/.claude-example/projects/-p-sd/${ID}.jsonl`;

  assert.deepEqual(relaunchEnv(argv, 'claude', path), [
    `CLAUDE_CODE_REMOTE_MEMORY_DIR=${home}/.claude`,
    `CLAUDE_CONFIG_DIR=${home}/.claude-example`,
  ]);
  assert.deepEqual(relaunchEnv(['claude'], 'claude', `${home}/.claude/projects/x/${ID}.jsonl`), []);
  assert.deepEqual(resumeArgvOf('claude', ID, [], ['A=1']), [
    'env',
    'A=1',
    'claude',
    '--resume',
    ID,
  ]);
});

test('snapshot leaves out exited agents and a second tab on the same session', () => {
  const rows = [
    row('t1', { session: 's1' }),
    row('t2', { session: 's1' }),
    row('t3', { session: 's3' }),
  ];
  const detailOf = (address) => ({
    detail: { argv: ['claude'] },
    session: { id: address === 't3' ? 's3' : 's1', cwd: '/p' },
  });
  const snap = snapshotOf(rows, SPACES, detailOf, (r) => r.address === 't3');

  assert.deepEqual(
    snap.entries.map((e) => e.address),
    ['t1']
  );
  assert.deepEqual(
    snap.skipped.map((s) => s.why),
    ['same session as another tab', 'agent exited to a shell']
  );
});

test('a space id now held by another space is not trusted', () => {
  const spaces = [
    { id: 'sp1', name: 'other' },
    { id: 'sp7', name: 'employment' },
  ];
  const plan = restorePlan([entry('a')], spaces, new Set());

  assert.equal(plan.steps[0].args.space, 'sp7');
});

// ---- journal and the one-process-per-session check ----

const NOW = Date.parse('2026-11-30T12:00:00Z');

test('a session live in another process is held back, even with --force', () => {
  const held = heldSessions([entry('abc')], {
    elsewhere: new Map([['abc', 4242]]),
    journaled: new Map(),
    now: NOW,
    force: true,
  });

  assert.match(held.get('abc'), /live in process 4242/);
});

test('a session an earlier restore opened minutes ago waits; --force or age lets it through', () => {
  const opened = (mins) =>
    new Map([['abc', { state: 'opened', at: new Date(NOW - mins * 60000).toISOString() }]]);
  const held = (journaled, force = false) =>
    heldSessions([entry('abc')], { elsewhere: new Map(), journaled, now: NOW, force });

  assert.match(held(opened(2)).get('abc'), /opened 2 min ago/);
  assert.equal(held(opened(2), true).size, 0);
  assert.equal(held(opened(30)).size, 0);
  assert.equal(
    held(new Map([['abc', { state: 'verified', at: new Date(NOW).toISOString() }]])).size,
    0
  );
});

test('liveClaudeSessions counts only a live pid started when its record says', (t) => {
  const root = mkdtempSync(pathJoin(tmpdir(), 'herd-live-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirp(pathJoin(root, 'sessions'));

  const rec = (pid, sessionId, procStart) =>
    write(pathJoin(root, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, procStart }));

  rec(11, 'live', 'Mon Nov 30 10:00:00 2026');
  rec(12, 'reused', 'Mon Nov 30 10:00:00 2026');
  rec(13, 'dead', 'Mon Nov 30 10:00:00 2026');
  rec(14, 'other', 'Mon Nov 30 10:00:00 2026');

  const live = liveClaudeSessions(['live', 'reused', 'dead'], {
    roots: [root],
    alive: (pid) => pid !== 13,
    start: (pid) => (pid === 12 ? 'Mon Nov 30 11:00:00 2026' : 'Mon Nov 30  10:00:00 2026'),
  });

  assert.deepEqual([...live], [['live', 11]]);
});

test('restore --apply journals each session, and a second run right after skips it', (t) => {
  const home = mkdtempSync(pathJoin(tmpdir(), 'herd-restore-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const dir = pathJoin(home, 'snaps');
  const snap = { taken: '2026-11-30T11:00:00Z', entries: [entry('abc123-1')], skipped: [] };

  mkdirp(dir);
  write(pathJoin(dir, '2026-11-30T11-00-00Z.json'), JSON.stringify(snap));

  const acts = [];
  const io = {
    dir,
    journal: pathJoin(home, 'journal.jsonl'),
    window: () => ({ spaces: SPACES }),
    rows: () => [],
    isAgent: () => true,
    isExited: () => false,
    act: (command, args) => (acts.push([command, args]), { terminal: 't50' }),
    liveElsewhere: () => new Map(),
    verifyMs: 0,
    now: () => Date.now(),
  };

  const first = restoreCommand(['--apply'], io);
  const second = restoreCommand(['--apply'], io);

  assert.match(first, /opened: .* in t50/);
  assert.match(first, /not seen live yet/);
  assert.equal(acts.length, 1);
  assert.match(second, /opened \d+ min ago by an earlier restore/);
});

test('restore --apply lockfile blocks a live concurrent restore and clears stale locks', (t) => {
  const home = mkdtempSync(pathJoin(tmpdir(), 'herd-restore-lock-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const dir = pathJoin(home, 'snaps');
  const journal = pathJoin(home, 'journal.jsonl');
  const lock = `${journal}.lock`;
  const snap = { taken: '2026-11-30T11:00:00Z', entries: [entry('abc123-lock')], skipped: [] };

  mkdirp(dir);
  write(pathJoin(dir, '2026-11-30T11-00-00Z.json'), JSON.stringify(snap));
  write(lock, JSON.stringify({ pid: 77777, at: Date.now() }));

  const acts = [];
  const baseIo = {
    dir,
    journal,
    lock,
    window: () => ({ spaces: SPACES }),
    rows: () => [],
    isAgent: () => true,
    isExited: () => false,
    act: (command, args) => (acts.push([command, args]), { terminal: 't51' }),
    liveElsewhere: () => new Map(),
    verifyMs: 0,
    now: () => Date.now(),
  };

  const blocked = restoreCommand(['--apply'], { ...baseIo, pidAlive: () => true });

  assert.match(blocked, /another restore is already running \(pid 77777\)/);
  assert.equal(acts.length, 0);
  process.exitCode = 0;

  const dry = restoreCommand([], { ...baseIo, pidAlive: () => true });

  assert.match(dry, /would restore 1 of 1/);

  const cleared = restoreCommand(['--apply'], { ...baseIo, pidAlive: () => false });

  assert.match(cleared, /opened: .* in t51/);
  assert.equal(acts.length, 1);
});

test('snapshot and restore preserve --backend rex in copy-paste hints and collapse rex live skips', (t) => {
  const home = mkdtempSync(pathJoin(tmpdir(), 'herd-restore-hint-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const dir = pathJoin(home, 'snaps');
  const entries = Array.from({ length: 6 }, (_, i) => ({
    ...entry(`live-${i}-0000`),
    status: null,
    backend: 'rex',
  }));
  const pending = { ...entry('new-0001-0000'), status: null, backend: 'rex' };
  const snap = {
    taken: '2026-11-30T11:00:00Z',
    backend: 'rex',
    entries: [...entries, pending],
    skipped: [],
  };
  const file = pathJoin(dir, 'saved here.json');
  const lines = snapshotLines(snap, file).join('\n');

  assert.match(lines, /status unknown/);
  assert.doesNotMatch(lines, /· null/);
  const restore = `herd --backend rex restore --from ${shellQuote(file)}`;

  assert.ok(lines.includes(`${restore} (dry run), then ${restore} --apply`));

  mkdirp(dir);
  write(pathJoin(dir, '2026-11-30T11-00-00Z.json'), JSON.stringify(snap));

  const rexTarget = {
    name: 'rex',
    plan: (list) => ({
      steps: [{ entry: list.at(-1), command: 'window', args: {} }],
      skipped: list.slice(0, 6).map((e) => ({ entry: e, why: 'already live in rex' })),
    }),
    command: () => 'rex --autostart=false window new …',
    note: () => '',
    apply: () => 'rex:11112222',
  };
  const io = {
    dir,
    journal: pathJoin(home, 'journal.jsonl'),
    target: rexTarget,
    window: () => ({ spaces: [] }),
    rows: () => [],
    isAgent: () => true,
    isExited: () => false,
    liveElsewhere: () => new Map(),
    verifyMs: 0,
    now: () => Date.now(),
  };

  const dry = restoreCommand([], io);

  assert.match(dry, /skip 6 sessions already live in the window/);
  assert.match(dry, /run them: herd --backend rex restore --apply$/m);

  const applied = restoreCommand(['--apply'], io);

  assert.match(applied, /herd --backend rex ls will show it once it starts/);
});
