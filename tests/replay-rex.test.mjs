// herd on the Rex backend against recorded `rex` 1.0.1 (rev 31) answers; no Rex server runs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BackendDown } from '../src/backend.mjs';
import * as rex from '../src/backends/rex.mjs';
import { rexCommands, rexSnapshotIo } from '../src/commands-rex.mjs';
import { matches, shellQuote, shownQuote } from '../src/snapshot.mjs';
import { call, replayHome, runHerd } from './fixtures/replay-env.mjs';

const PROCARGS = fileURLToPath(new URL('../src/backends/procargs.py', import.meta.url));

const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';
const S1 = 'session:5e551011-0000-4000-8000-000000000001';
const W1 = 'window:0000aaaa-0000-4000-8000-000000000001';
const BLOCK = 'block:b10c0001-0000-4000-8000-000000000001';
const BLOCK2 = 'block:b10c0002-0000-4000-8000-000000000002';
const R = ['--autostart=false'];

const api = (method, args, prefix = R) => [...prefix, 'api', 'call', method, JSON.stringify(args)];

const view = (label, blocks = [{ block_id: BLOCK, label: 'shell' }]) => ({
  revision: 1,
  session_id: S1,
  label,
  active_window_id: W1,
  windows: [
    {
      window_id: W1,
      label: 'shell',
      focused_block_id: blocks[0]?.block_id ?? BLOCK,
      layers: [
        {
          layer_id: 'layer:1',
          kind: 'tiled',
          blocks: blocks.map((b) => ({
            creator_name: 'com.superlogical.terminal',
            flavor: 'com.superlogical.terminal.shell',
            ...b,
          })),
        },
      ],
    },
  ],
});

const SHELL_PROCESS = {
  last_exit: null,
  child: { pid: 999980, user_id: 501, name: 'zsh', argv0: '-zsh', cwd: '/fixture' },
  foreground: { pid: 999981, user_id: 501, name: 'zsh', argv0: '-zsh', cwd: '/fixture' },
};

const EMPTY_STATUS = { records: [] };
const WHOAMI_LOCAL = call('rex', [...R, 'whoami', '--json'], {
  endpoint: 'unix:///fixture/server.sock',
  rex_version: '1.0.1',
  api_revision: 31,
});
const BOSUN_OFF = call('protect-hook', [], { phase: 'off' });

function rexWindowCalls(process = SHELL_PROCESS, status = EMPTY_STATUS, prefix = R) {
  return [
    call('rex', [...prefix, 'api', 'call', 'session.list'], {
      sessions: [{ session_id: S1, label: 'atlas' }],
    }),
    call('rex', [...prefix, 'api', 'call', '-s', S1, 'session.view'], view('atlas')),
    call(
      'rex',
      api('block.method', { session_id: S1, block_id: BLOCK, method: 'process' }, prefix),
      process
    ),
    call(
      'rex',
      api('block.method', { session_id: S1, block_id: BLOCK, method: 'program_status' }, prefix),
      status
    ),
    call('rex', [...prefix, 'whoami', '--json'], {
      endpoint: 'unix:///fixture/server.sock',
      rex_version: '1.0.1',
      api_revision: 31,
    }),
  ];
}

const entry = (session, space, tab) => ({
  address: 't1',
  space,
  spaceId: 'sp-old',
  spaceFolder: `/fixture/${space}`,
  tab,
  program: 'claude',
  session,
  cwd: `/fixture/${space}`,
  status: 'idle',
  at: 0,
  backend: 'herdr',
  argv: ['claude', '--model', 'opus', '--resume', session],
});

function seedSnapshot(home) {
  const dir = join(home, '.local/state/herd/snapshots');
  const snap = {
    taken: '2026-11-30T11:00:00.000Z',
    backend: 'herdr',
    entries: [entry(A, 'atlas', 'build'), entry(B, 'audio', 'voice')],
    skipped: [],
  };

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '2026-11-30T11-00-00Z.json'), JSON.stringify(snap));
}

const windowNew = [
  ...R,
  'window',
  'new',
  'build',
  '-s',
  S1,
  '-c',
  '/fixture/atlas',
  '--focus=false',
  '--interactive',
  '--json',
  '--',
  'claude',
  '--model',
  'opus',
  '--resume',
  A,
];

const sessionNew = [
  ...R,
  'new',
  'audio',
  '-c',
  '/fixture/audio',
  '--window',
  'voice',
  '--interactive',
  '--json',
  '--',
  'claude',
  '--model',
  'opus',
  '--resume',
  B,
];

// ---- pure helpers ----

test('rexStatus maps OSC 7501 root states, filters stale owner.pid, and elevates blocked child', () => {
  assert.deepEqual(rex.rexStatus(null, 100), {
    status: null,
    statusUnknown: true,
    kind: null,
    app: null,
    title: null,
    msg: null,
    record: null,
  });
  assert.equal(rex.rexStatus({ records: [] }, 100).statusUnknown, true);

  // Stale owner pid ignored (fail-closed unknown).
  const stale = {
    records: [{ state: 'idle', app: 'claude-code', owner: { pid: 999, name: 'claude' } }],
  };

  assert.equal(rex.rexStatus(stale, 100).status, null);
  assert.equal(rex.rexStatus(stale, 100).statusUnknown, true);

  // Known root state.
  const working = {
    records: [
      {
        state: 'working',
        app: 'claude-code',
        title: 'Build',
        msg: 'running tests',
        owner: { pid: 100, name: 'claude' },
      },
    ],
  };

  assert.deepEqual(rex.rexStatus(working, 100), {
    status: 'working',
    statusUnknown: false,
    kind: null,
    app: 'claude-code',
    title: 'Build',
    msg: 'running tests',
    record: working.records[0],
  });

  // Persistent child blocked elevates idle root (rev 31 behavior).
  const elevated = {
    records: [
      { state: 'idle', app: 'claude-code', owner: { pid: 100, name: 'claude' } },
      {
        id: 'sub/1',
        state: 'blocked',
        kind: 'permission',
        effective_app: 'claude-code',
        msg: 'approve bash',
        owner: { pid: 100, name: 'claude' },
      },
    ],
  };

  const out = rex.rexStatus(elevated, 100);

  assert.equal(out.status, 'blocked');
  assert.equal(out.statusUnknown, false);
  assert.equal(out.kind, 'permission');
  assert.equal(out.app, 'claude-code');
  assert.equal(out.msg, 'approve bash');

  // Error root is NOT downgraded by a blocked child.
  const errored = {
    records: [
      { state: 'error', app: 'claude-code', owner: { pid: 100 } },
      { id: 'sub/1', state: 'blocked', kind: 'question', owner: { pid: 100 } },
    ],
  };

  assert.equal(rex.rexStatus(errored, 100).status, 'error');

  // Unmapped state fails closed to unknown.
  const unmapped = {
    records: [{ state: 'paused', app: 'claude-code', owner: { pid: 100 } }],
  };

  assert.equal(rex.rexStatus(unmapped, 100).status, null);
  assert.equal(rex.rexStatus(unmapped, 100).statusUnknown, true);

  // Orphan blocked child with no root elevates.
  const orphan = {
    records: [{ id: 'sub/2', state: 'blocked', kind: 'auth', effective_app: 'claude-code' }],
  };

  assert.equal(rex.rexStatus(orphan, 100).status, 'blocked');
  assert.equal(rex.rexStatus(orphan, 100).kind, 'auth');
});

test('blockAddress and normalizeRexAddress handle case and rex:block:<uuid>', () => {
  assert.equal(rex.blockAddress(BLOCK), 'rex:b10c0001');
  assert.equal(rex.blockAddress(BLOCK, 12), 'rex:b10c0001-000');
  assert.equal(rex.blockAddress(null), null);
  assert.equal(rex.normalizeRexAddress('rex:B10C0001'), 'rex:b10c0001');
  assert.equal(
    rex.normalizeRexAddress(`rex:block:${BLOCK.slice(6).toUpperCase()}`),
    `rex:${BLOCK.slice(6)}`
  );
  assert.equal(rex.normalizeRexAddress('rex:short'), null);
  assert.equal(rex.normalizeRexAddress('rex:--------'), null);
  assert.equal(rex.normalizeRexAddress('rex:0123-567'), null);
  assert.equal(rex.normalizeRexAddress('rex:block:--------'), null);
  assert.equal(rex.normalizeRexAddress('t7'), null);
});

test('UUIDv7 8-hex-char collisions are disambiguated across addressesFor, rexBlockPids, and restoreTarget', () => {
  const b1 = 'block:abcde123-36df-7000-8000-000000000001';
  const b2 = 'block:abcde123-371e-7000-8000-000000000002';
  const map = rex.addressesFor([b1, b2]);

  assert.equal(map.get(b1), 'rex:abcde123-36');
  assert.equal(map.get(b2), 'rex:abcde123-37');
  assert.equal(rex.disambiguateBlockAddress(b2, [b1]), 'rex:abcde123-37');

  const pidsRes = rex.rexBlockPids(b2, {
    sessions: () => [{ session_id: S1, label: 'atlas' }],
    view: () =>
      view('atlas', [
        { block_id: b1, label: 'first' },
        { block_id: b2, label: 'second' },
      ]),
    process: () => ({ last_exit: null, child: { pid: 400 }, foreground: { pid: 401 } }),
  });

  assert.equal(pidsRes.ok, true);
  assert.equal(pidsRes.address, 'rex:abcde123-37');

  const target = rex.restoreTarget(
    { matches, shellQuote },
    {
      cli: (() => {
        const created = [b1, b2];
        let i = 0;

        return () => ({ window_id: `window:w${i}`, block_ids: [created[i++]] });
      })(),
    }
  );
  const plan = target.plan(
    [entry(A, 'atlas', 'one'), entry(B, 'atlas', 'two')],
    { spaces: [{ id: S1, name: 'atlas', tabs: [] }] },
    new Set()
  );
  const made = new Map();

  assert.equal(target.apply(plan.steps[0], made), 'rex:abcde123');
  assert.equal(target.apply(plan.steps[1], made), 'rex:abcde123-37');
});

test('normalizeKey maps return -> enter on Rex and arrow aliases on both backends', () => {
  assert.equal(rex.normalizeKey('return', 'rex'), 'enter');
  assert.equal(rex.normalizeKey('Return', 'rex'), 'enter');
  assert.equal(rex.normalizeKey('escape', 'rex'), 'esc');
  assert.equal(rex.normalizeKey('down', 'rex'), '[ArrowDown]');
  assert.equal(rex.normalizeKey('up', 'rex'), '[ArrowUp]');
  assert.equal(rex.normalizeKey('left', 'rex'), '[ArrowLeft]');
  assert.equal(rex.normalizeKey('right', 'rex'), '[ArrowRight]');
  assert.equal(rex.normalizeKey('bs', 'rex'), 'backspace');
  assert.equal(rex.normalizeKey('ctrl+c', 'rex'), 'ctrl+c');
  assert.equal(rex.normalizeKey('A', 'rex'), 'A');
  assert.equal(rex.normalizeKey('[ArrowDown]', 'herdr'), 'down');
  assert.equal(rex.normalizeKey('return', 'herdr'), 'enter');
  assert.equal(rex.normalizeKey('escape', 'herdr'), 'esc');
});

test('rexEnv strips REX_ENV_STRIP and preserves other env keys', () => {
  const cleaned = rex.rexEnv({
    PATH: '/usr/bin',
    HOME: '/tmp/h',
    REX_BLOCK: BLOCK,
    REX_WINDOW: W1,
    REX_SESSION: S1,
    REX_CUSTOM: 'keep',
    REPLAY_FIXTURE: '/tmp/f.json',
  });

  assert.equal(cleaned.REX_BLOCK, undefined);
  assert.equal(cleaned.REX_WINDOW, undefined);
  assert.equal(cleaned.REX_SESSION, undefined);
  assert.equal(cleaned.REX_CUSTOM, 'keep');
  assert.equal(cleaned.REPLAY_FIXTURE, '/tmp/f.json');
  assert.equal(cleaned.PATH, '/usr/bin');
});

test('isClaudeProcess detects versioned native claude binaries', () => {
  assert.equal(
    rex.isClaudeProcess({
      name: '2.1.332',
      path: '/Users/example/.local/share/claude/versions/2.1.332',
      argv0: '2.1.332',
    }),
    true
  );
  assert.equal(rex.isClaudeProcess({ name: 'zsh', argv0: '-zsh' }), false);
});

test('rexBin skips directories and non-executable files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herd-rexbin-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dirA = join(dir, 'a');
  const dirB = join(dir, 'b');
  const dirC = join(dir, 'c');

  mkdirSync(join(dirA, 'rex'), { recursive: true });
  mkdirSync(dirB, { recursive: true });
  writeFileSync(join(dirB, 'rex'), '#!/bin/sh\n');
  chmodSync(join(dirB, 'rex'), 0o644);
  mkdirSync(dirC, { recursive: true });
  writeFileSync(join(dirC, 'rex'), '#!/bin/sh\n');
  chmodSync(join(dirC, 'rex'), 0o755);

  assert.equal(rex.rexBin({ PATH: `${dirA}:${dirB}:${dirC}`, HOME: dir }), join(dirC, 'rex'));
  assert.equal(rex.rexBin({ HERD_REX_BIN: join(dirB, 'rex') }), null);
  assert.equal(rex.rexBin({ HERD_REX_BIN: join(dirC, 'rex') }), join(dirC, 'rex'));
});

test('rexServerLocal caches unix/loopback as local and rejects remote endpoints', () => {
  rex.resetLocalServerCache();

  let calls = 0;
  const localIo = {
    whoami: () => {
      calls++;

      return { endpoint: 'unix:///tmp/rex.sock' };
    },
  };

  assert.equal(rex.rexServerLocal(localIo, {}), true);
  assert.equal(rex.rexServerLocal(localIo, {}), true);
  assert.equal(calls, 1);

  const loopbackIo = { whoami: () => ({ endpoint: 'http://127.0.0.1:7777' }) };
  const remoteIo = { whoami: () => ({ endpoint: 'https://remote.example.org:7777' }) };
  const downIo = {
    whoami: () => {
      throw new BackendDown('rex', 'down');
    },
  };

  assert.equal(rex.rexServerLocal(loopbackIo, {}), true);
  assert.equal(rex.rexServerLocal(remoteIo, {}), false);
  assert.throws(() => rex.rexServerLocal(downIo, {}), BackendDown);
});

test('procargs.py --batch returns current pid argv and null for missing pid', () => {
  const out = JSON.parse(
    execFileSync('/usr/bin/python3', [PROCARGS, '--batch', String(process.pid), '999999999'], {
      encoding: 'utf8',
    })
  );

  assert.ok(Array.isArray(out[String(process.pid)]));
  assert.equal(out['999999999'], null);
});

test('rexProbe returns tri-state ok, gone, and null on BackendDown/unreadable', () => {
  const base = {
    sessions: () => [{ session_id: S1, label: 'atlas' }],
    view: () => view('atlas'),
    process: () => SHELL_PROCESS,
    whoami: () => ({ endpoint: 'unix:///fixture/server.sock' }),
  };

  const live = rex.rexProbe('rex:b10c0001', base);

  assert.equal(live.ok, true);
  assert.equal(live.detail.address, 'rex:b10c0001');

  assert.deepEqual(rex.rexProbe('rex:ffffffff', base), { gone: true });

  const finished = rex.rexProbe('rex:b10c0001', {
    ...base,
    process: () => ({ last_exit: { exit_code: 0 }, foreground: null }),
  });

  assert.deepEqual(finished, { gone: true });

  const down = rex.rexProbe('rex:b10c0001', {
    ...base,
    sessions: () => {
      throw new BackendDown('rex', 'no server');
    },
  });

  assert.equal(down, null);

  const unreadable = rex.rexProbe('rex:b10c0001', {
    ...base,
    process: () => {
      throw new Error('temporary error');
    },
  });

  assert.equal(unreadable, null);
});

test('rexBlockPids collects deduplicated child/foreground/ancestor pids and rethrows BackendDown', () => {
  const io = {
    sessions: () => [{ session_id: S1, label: 'atlas' }],
    view: () => view('atlas'),
    process: () => ({
      last_exit: null,
      child: { pid: 100, name: 'zsh' },
      foreground: { pid: 300, name: 'claude' },
      ancestors: [{ pid: 100 }, { pid: 200 }],
    }),
  };

  for (const input of [BLOCK, BLOCK.slice(6), 'rex:b10c0001', `rex:${BLOCK}`]) {
    const res = rex.rexBlockPids(input, io);

    assert.equal(res.ok, true);
    assert.equal(res.address, 'rex:b10c0001');
    assert.deepEqual(res.pids, [100, 300, 200]);
  }

  assert.deepEqual(rex.rexBlockPids('block:ffffffff-0000-4000-8000-000000000000', io), {
    ok: false,
    gone: true,
  });

  assert.throws(
    () =>
      rex.rexBlockPids(BLOCK, {
        ...io,
        sessions: () => {
          throw new BackendDown('rex', 'stopped');
        },
      }),
    BackendDown
  );
});

test('restoreTarget quotes full binary path when rex is outside PATH and honors HERD_REX_SERVER', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herd-restore-bin-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const customBin = join(dir, 'My Rex', 'rex');

  mkdirSync(join(dir, 'My Rex'), { recursive: true });
  writeFileSync(customBin, '#!/bin/sh\n');
  chmodSync(customBin, 0o755);

  const target = rex.restoreTarget({ matches, shellQuote }, rex.REX_IO, {
    PATH: '',
    HERD_REX_BIN: customBin,
    HERD_REX_SERVER: 'unix:///tmp/r.sock',
  });
  const plan = target.plan([entry(A, 'atlas', 'build')], { spaces: [] }, new Set());
  const cmd = target.command(plan.steps[0]);

  assert.ok(cmd.startsWith(`'${customBin}' -S unix:///tmp/r.sock --autostart=false new atlas`));

  const skipped = target.plan([entry(A, 'atlas', 'build')], { spaces: [] }, new Set([A]));

  assert.equal(skipped.skipped[0].why, 'already live in the window');
});

test('a name rex would read as an option is refused, never put on its command line', () => {
  const at = { folder: '/fixture', argv: ['claude'] };

  for (const bad of ['--server=127.0.0.1:1', '--env=A=B', '-S']) {
    const refused = /refused: rex would read the name .* as an option/;

    assert.throws(() => rex.windowNewArgs(S1, { ...at, name: bad }), refused);
    assert.throws(() => rex.sessionNewArgs({ ...at, space: bad }), refused);
    assert.throws(() => rex.sessionNewArgs({ ...at, space: 'atlas', name: bad }), refused);

    const target = rex.restoreTarget({ matches, shellQuote });
    const entries = [entry(A, 'atlas', bad), entry(B, bad, 'build')];
    const plan = target.plan(entries, { spaces: [] }, new Set());

    assert.equal(plan.steps.length, 0);
    assert.ok(plan.skipped.every((s) => /as an option/.test(s.why)));
  }
});

// ---- restore & snapshot replays ----

test('restore --backend rex (dry) prints a rex window per session, a rex new per missing space', (t) => {
  const env = replayHome(t);

  seedSnapshot(env.home);

  const out = runHerd(env, ['--backend', 'rex', 'restore'], { calls: rexWindowCalls() });

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /would restore 2 of 2 sessions into rex/);
  assert.ok(
    out.stdout.includes(
      `rex --autostart=false window new build -s ${S1} -c /fixture/atlas --focus=false --interactive --json -- claude --model opus --resume ${A}`
    )
  );
  assert.ok(
    out.stdout.includes(
      `rex --autostart=false new audio -c /fixture/audio --window voice --interactive --json -- claude --model opus --resume ${B}`
    )
  );
  assert.ok(!out.calls.some((c) => c.includes('new')), 'a dry run opens nothing');
});

test('restore --apply --backend rex opens each session once and journals it', (t) => {
  const env = replayHome(t);

  seedSnapshot(env.home);

  const calls = [
    ...rexWindowCalls(),
    call('rex', windowNew, {
      window_id: 'window:w2',
      block_ids: ['block:0123abcd-0000-4000-8000-000000000009'],
    }),
    call('rex', sessionNew, {
      session_id: 'session:new',
      initial_windows: [
        { window_id: 'window:w3', block_ids: ['block:4567cdef-0000-4000-8000-00000000000a'] },
      ],
    }),
  ];
  const first = runHerd(env, ['restore', '--apply', '--backend', 'rex'], { calls });

  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /opened: atlas \/ build in rex:0123abcd/);
  assert.match(first.stdout, /opened: audio \/ voice in rex:4567cdef/);

  const again = runHerd(env, ['--backend', 'rex', 'restore', '--apply'], { calls });

  assert.match(again.stdout, /restoring 0 of 2/);
  assert.match(again.stdout, /opened \d+ min ago by an earlier restore/);
  assert.ok(!again.calls.some((c) => c.includes('new')), 'the second run opens nothing');
});

test('rex not running (exit 4 or error) is BackendDown exit 5, never an empty window', (t) => {
  const env = replayHome(t);

  seedSnapshot(env.home);

  for (const status of [1, 4]) {
    const calls = [
      {
        bin: 'rex',
        args: [...R, 'api', 'call', 'session.list'],
        stdout: '',
        stderr: 'no server',
        status,
      },
    ];
    const out = runHerd(env, ['--backend', 'rex', 'restore'], { calls });

    assert.equal(out.status, 5);
    assert.match(out.stdout, /rex is not running or unreadable \(no server\)/);
  }
});

test('nil slices (sessions: null, windows: null) are empty, not BackendDown', (t) => {
  const env = replayHome(t);
  const nilSessions = runHerd(env, ['--backend', 'rex', 'ls'], {
    calls: [call('rex', [...R, 'api', 'call', 'session.list'], { sessions: null })],
  });

  assert.equal(nilSessions.status, 0, nilSessions.stdout + nilSessions.stderr);
  assert.equal(nilSessions.stdout, '0 sessions in rex: none.\n');

  const nilWindows = runHerd(env, ['--backend', 'rex', 'ls'], {
    calls: [
      call('rex', [...R, 'api', 'call', 'session.list'], {
        sessions: [{ session_id: S1, label: 'empty' }],
      }),
      call('rex', [...R, 'api', 'call', '-s', S1, 'session.view'], {
        revision: 2,
        session_id: S1,
        label: 'empty',
        windows: null,
      }),
    ],
  });

  assert.equal(nilWindows.status, 0, nilWindows.stdout + nilWindows.stderr);
  assert.equal(nilWindows.stdout, '0 sessions in rex: none.\n');
});

test('HERD_REX_SERVER prepends -S <server> before --autostart=false', (t) => {
  const env = replayHome(t);
  const srv = 'unix:///tmp/custom-rex.sock';
  const out = runHerd(
    env,
    ['--backend', 'rex', 'ls'],
    { calls: rexWindowCalls(SHELL_PROCESS, EMPTY_STATUS, ['-S', srv, ...R]) },
    { HERD_REX_SERVER: srv }
  );

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(out.calls[0][1], '-S');
  assert.equal(out.calls[0][2], srv);
  assert.equal(out.calls[0][3], '--autostart=false');
});

test('snapshot on rex leaves out a session whose argv cannot be read, never guessing flags', (t) => {
  const env = replayHome(t);
  const claude = {
    last_exit: null,
    foreground: { pid: 999982, user_id: 501, name: 'claude', argv0: 'claude', cwd: '/fixture' },
  };
  const out = runHerd(env, ['--backend', 'rex', 'snapshot'], { calls: rexWindowCalls(claude) });

  assert.equal(out.status, 1);
  assert.match(out.stdout, /no agent sessions/);
});

test('snapshot reuses batched procargs.py once and never prints null status', () => {
  let batchCalls = 0;
  let singleCalls = 0;
  const io = {
    sessions: () => [{ session_id: S1, label: 'atlas' }],
    view: () => view('atlas'),
    process: () => CLAUDE_PROCESS,
    programStatus: () => EMPTY_STATUS,
    whoami: () => ({ endpoint: 'unix:///fixture/server.sock' }),
    argvBatch: (pids) => {
      batchCalls++;

      return { [String(pids[0])]: ['claude', '--model', 'opus'] };
    },
    argv: () => {
      singleCalls++;

      return null;
    },
  };
  const shared = {
    isAgent: (r) => r.app === 'claude-code',
    isExited: () => false,
    rowsOf: (win, feed) => [
      {
        address: 'rex:b10c0001',
        pane: BLOCK,
        app: 'claude-code',
        status: null,
        space: 'atlas',
        tab: 'shell',
        tabId: W1,
        session: feed.sessions[0]?.id ?? null,
        program: feed.sessions[0]?.program ?? null,
        path: null,
        at: 0,
      },
    ],
    sessionOf: () => ({ id: A, program: 'claude', cwd: '/fixture/atlas' }),
    transcriptOf: () => null,
    mtimeOf: () => 0,
    liveElsewhere: () => new Map(),
  };
  const snapIo = rexSnapshotIo(shared, io, { prefetched: rex.rexWindow(io) });
  const rows = snapIo.rows(snapIo.window());
  const detail = snapIo.detailOf('rex:b10c0001');

  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 0);
  assert.equal(rows[0].status, 'unknown');
  assert.deepEqual(detail.detail.foreground.argv, ['claude', '--model', 'opus']);
  assert.equal(detail.detail.exactArgv, true);
});

test('classifyRexError maps exit 4 to BackendDown (5) and exit 3 to RexNotFound (1)', () => {
  const down = rex.classifyRexError({ status: 4, stderr: 'no Rex server is running' });
  const missing = rex.classifyRexError({ status: 3, stderr: 'block not found' });

  assert.ok(down instanceof BackendDown);
  assert.equal(down.code, 5);
  assert.ok(missing instanceof rex.RexNotFound);
  assert.equal(missing.code, 1);
  assert.equal(missing.notFound, true);
});

test('rexWindow uses script -> argv0 -> name precedence for foreground detection', () => {
  const win = rex.rexWindow({
    sessions: () => [{ session_id: S1, label: 'atlas' }],
    view: () => view('atlas'),
    process: () => ({
      last_exit: null,
      foreground: { pid: 555, name: 'node', argv0: 'node', script: '/usr/local/bin/codex' },
    }),
    programStatus: () => EMPTY_STATUS,
  });
  const term = win.spaces[0].tabs[0].terminals[0];

  assert.equal(term.app, 'codex');
  assert.equal(term.foreground, 'codex');
});

test('rexList uses readCache/writeCache hooks and bypasses cache on --fresh', async () => {
  let stored = null;
  let sessionCalls = 0;
  const io = {
    sessions: () => {
      sessionCalls++;

      return [];
    },
  };
  const shared = {
    flags: (argv) => ({
      has: (f) => argv.includes(f),
      rest: argv.filter((a) => !a.startsWith('--')),
    }),
    withLastTurn: (rows) => rows,
    rowsOf: () => [],
    sessionOf: () => null,
    transcriptOf: () => null,
    mtimeOf: () => 0,
    isAgent: () => false,
    ago: () => '',
    readCache: (b) => (b === 'rex' ? stored : null),
    writeCache: (rows, b) => {
      if (b === 'rex') {
        stored = rows;
      }
    },
  };
  const cmds = rexCommands(shared, io);

  await cmds.ls([]);
  await cmds.ls([]);
  assert.equal(sessionCalls, 1);

  await cmds.ls(['--fresh']);
  assert.equal(sessionCalls, 2);
});

// ---- read side ----

const CLAUDE_PID = 999982;
const CLAUDE_PROCESS = {
  last_exit: null,
  child: { pid: 999980, user_id: 501, name: 'zsh', argv0: '-zsh', cwd: '/fixture/atlas' },
  foreground: {
    pid: CLAUDE_PID,
    user_id: 501,
    name: 'claude',
    argv0: 'claude',
    cwd: '/fixture/atlas',
  },
};

const CLAUDE_WORKING = {
  records: [
    {
      state: 'working',
      app: 'claude-code',
      effective_app: 'claude-code',
      owner: { pid: CLAUDE_PID, name: 'claude' },
    },
  ],
};

const CLAUDE_IDLE = {
  records: [
    {
      state: 'idle',
      app: 'claude-code',
      effective_app: 'claude-code',
      owner: { pid: CLAUDE_PID, name: 'claude' },
    },
  ],
};

const CLAUDE_CHILD_BLOCKED = {
  records: [
    { state: 'idle', app: 'claude-code', owner: { pid: CLAUDE_PID, name: 'claude' } },
    {
      id: 'sub/1',
      state: 'blocked',
      kind: 'permission',
      effective_app: 'claude-code',
      owner: { pid: CLAUDE_PID, name: 'claude' },
    },
  ],
};

function seedClaude(home) {
  const sessions = join(home, '.claude/sessions');
  const project = join(home, '.claude/projects/-fixture-atlas');
  const rows = [
    {
      parentUuid: null,
      type: 'user',
      sessionId: A,
      timestamp: '2026-11-30T10:00:00.000Z',
      message: { role: 'user', content: 'ship it' },
    },
    {
      parentUuid: 'u1',
      type: 'assistant',
      sessionId: A,
      timestamp: '2026-11-30T10:01:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Shipped.' }] },
    },
  ];

  mkdirSync(sessions, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(sessions, `${CLAUDE_PID}.json`),
    JSON.stringify({ pid: CLAUDE_PID, sessionId: A, cwd: '/fixture/atlas' })
  );
  writeFileSync(join(project, `${A}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

test('ls on rex: shows status unknown when OSC 7501 absent, real state when present', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const unknownOut = runHerd(env, ['--backend', 'rex', 'ls'], {
    calls: rexWindowCalls(CLAUDE_PROCESS),
  });

  assert.equal(unknownOut.status, 0, unknownOut.stdout + unknownOut.stderr);
  assert.match(unknownOut.stdout, /^1 session in rex: 1 status unknown\.$/m);
  assert.match(
    unknownOut.stdout,
    /^rex:b10c0001  atlas \/ shell  claude · status unknown · \d+[mhd]$/m
  );

  const blockedOut = runHerd(env, ['--backend', 'rex', 'ls'], {
    calls: rexWindowCalls(CLAUDE_PROCESS, CLAUDE_CHILD_BLOCKED),
  });

  assert.equal(blockedOut.status, 0, blockedOut.stdout + blockedOut.stderr);
  assert.match(blockedOut.stdout, /^1 session in rex: 1 needs you\.$/m);
  assert.match(blockedOut.stdout, /needs you \(permission\)/);

  const json = JSON.parse(
    runHerd(env, ['ls', '--json', '--backend', 'rex'], {
      calls: rexWindowCalls(CLAUDE_PROCESS, CLAUDE_CHILD_BLOCKED),
    }).stdout
  );

  assert.equal(json[0].session, A);
  assert.equal(json[0].status, 'blocked');
  assert.equal(json[0].statusUnknown, false);
  assert.equal(json[0].statusKind, 'permission');
  assert.equal(json[0].cwd, '/fixture/atlas');
});

test('ls on rex --old --json returns [] and leaves shells out unless --all', (t) => {
  const env = replayHome(t);
  const oldJson = runHerd(env, ['--backend', 'rex', 'ls', '--old', '--json'], { calls: [] });

  assert.equal(oldJson.status, 0);
  assert.deepEqual(JSON.parse(oldJson.stdout), []);

  // A bare shell with OSC 7501 app=claude-code must NOT count as an agent!
  const spoofedShell = {
    records: [{ state: 'idle', app: 'claude-code', owner: { pid: SHELL_PROCESS.foreground.pid } }],
  };
  const plain = runHerd(env, ['--backend', 'rex', 'ls'], {
    calls: rexWindowCalls(SHELL_PROCESS, spoofedShell),
  });
  const all = runHerd(env, ['--backend', 'rex', 'ls', '--all'], { calls: rexWindowCalls() });

  assert.equal(plain.stdout, '0 sessions in rex: none.\n');
  assert.match(all.stdout, /rex:b10c0001  atlas \/ shell  zsh · status unknown/);
});

test('ls on rex skips local PID session binding when whoami reports a remote server', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const calls = [
    ...rexWindowCalls(CLAUDE_PROCESS, CLAUDE_IDLE).slice(0, 4),
    call('rex', [...R, 'whoami', '--json'], { endpoint: 'https://remote.example.org:9443' }),
  ];
  const json = JSON.parse(runHerd(env, ['--backend', 'rex', 'ls', '--json'], { calls }).stdout);

  assert.equal(json[0].session, null);
  assert.equal(json[0].status, 'idle');
});

test('last on rex reads only the matched block process (not sibling blocks)', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const calls = [
    call('rex', [...R, 'api', 'call', 'session.list'], {
      sessions: [{ session_id: S1, label: 'atlas' }],
    }),
    call(
      'rex',
      [...R, 'api', 'call', '-s', S1, 'session.view'],
      view('atlas', [
        { block_id: BLOCK, label: 'lead' },
        { block_id: BLOCK2, label: 'other' },
      ])
    ),
    call(
      'rex',
      api('block.method', { session_id: S1, block_id: BLOCK, method: 'process' }),
      CLAUDE_PROCESS
    ),
    WHOAMI_LOCAL,
  ];
  const out = runHerd(env, ['--backend', 'rex', 'last', 'rex:b10c0001'], { calls });

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /asked: ship it\nsaid: Shipped\./);
  assert.ok(!out.calls.some((c) => JSON.stringify(c).includes(BLOCK2)));
});

test('read on rex supports positional lines, --lines, --json, skips process calls, rejects NaN', (t) => {
  const env = replayHome(t);
  const viewOnly = [
    call('rex', [...R, 'api', 'call', 'session.list'], {
      sessions: [{ session_id: S1, label: 'atlas' }],
    }),
    call('rex', [...R, 'api', 'call', '-s', S1, 'session.view'], view('atlas')),
    call('rex', [...R, 'capture', '-s', S1, '-b', BLOCK, '--trim'], 'one\ntwo\nthree\n'),
  ];
  const plain = runHerd(env, ['--backend', 'rex', 'read', 'rex:b10c0001', '2'], {
    calls: viewOnly,
  });

  assert.equal(plain.stdout, 'two\nthree\n');
  assert.ok(!plain.calls.some((c) => JSON.stringify(c).includes('block.method')));

  const jsonOut = runHerd(
    env,
    ['--backend', 'rex', 'read', `rex:${BLOCK}`, '--lines', '2', '--json'],
    { calls: viewOnly }
  );

  assert.equal(jsonOut.status, 0, jsonOut.stdout + jsonOut.stderr);
  assert.deepEqual(JSON.parse(jsonOut.stdout), {
    backend: 'rex',
    address: 'rex:b10c0001',
    text: 'two\nthree',
    lines: 2,
  });

  const allOut = runHerd(env, ['--backend', 'rex', 'read', 'rex:b10c0001', '--lines=0', '--json'], {
    calls: viewOnly,
  });

  assert.deepEqual(JSON.parse(allOut.stdout).lines, 3);

  const bad = runHerd(env, ['--backend', 'rex', 'read', 'rex:b10c0001', 'nope'], { calls: [] });

  assert.equal(bad.status, 2);
});

test('an address that names no block, or a bare one, refuses', (t) => {
  const env = replayHome(t);
  const missing = runHerd(env, ['--backend', 'rex', 'read', 'rex:ffffffff'], {
    calls: rexWindowCalls().slice(0, 2),
  });
  const bare = runHerd(env, ['--backend', 'rex', 'read', 't7'], { calls: [] });

  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /no Rex terminal block with that id/);
  assert.equal(bare.status, 6);
  assert.match(bare.stdout, /t7 is a herdr address and herd is on rex/);
});

// ---- seam verbs: get, keys, type ----

test('rexCommands get, keys, and type follow the rev 31 seam contract', () => {
  const sent = [];
  const io = {
    sessions: () => [{ session_id: S1, label: 'atlas' }],
    view: () => view('atlas'),
    process: () => CLAUDE_PROCESS,
    programStatus: () => CLAUDE_CHILD_BLOCKED,
    whoami: () => ({ endpoint: 'unix:///fixture/server.sock' }),
    argv: () => ['claude', '--model', 'opus', '--resume', A],
    sendKey: (s, b, keys) => sent.push(['keys', s, b, keys]),
    write: (s, b, data) => {
      sent.push(['write', s, b, data]);

      return { bytes_written: data.length };
    },
    paste: (s, b, text) => sent.push(['paste', s, b, text]),
  };
  const cmds = rexCommands({}, io);

  const got = JSON.parse(cmds.get(['rex:B10C0001', '--json']));

  assert.deepEqual(got, {
    backend: 'rex',
    address: 'rex:b10c0001',
    state: 'live',
    foreground: {
      pid: CLAUDE_PID,
      argv: ['claude', '--model', 'opus', '--resume', A],
      cwd: '/fixture/atlas',
    },
    status: {
      state: 'blocked',
      kind: 'permission',
      app: 'claude-code',
      title: null,
      msg: null,
    },
    statusKnown: true,
    space: 'atlas',
    tab: 'shell',
    records: {},
  });

  const prevExit = process.exitCode;
  const missing = JSON.parse(cmds.get(['rex:ffffffff', '--json']));

  assert.equal(missing.error, 'not_found');
  assert.equal(process.exitCode, 1);
  process.exitCode = prevExit;

  assert.throws(
    () => cmds.keys(['rex:b10c0001']),
    (e) => e.code === 2
  );
  assert.equal(
    cmds.keys(['rex:b10c0001', 'down', 'return', 'escape']),
    'sent 3 keys to rex:b10c0001'
  );
  assert.deepEqual(sent.at(-1), ['keys', S1, BLOCK, ['[ArrowDown]', 'enter', 'esc']]);

  assert.equal(cmds.type(['rex:b10c0001', '/clear']), 'typed 6 chars to rex:b10c0001');
  assert.deepEqual(sent.at(-1), ['write', S1, BLOCK, '/clear']);

  assert.equal(
    cmds.type(['rex:b10c0001', '--paste', 'hi', 'there']),
    'pasted 8 chars to rex:b10c0001'
  );
  assert.deepEqual(sent.at(-1), ['paste', S1, BLOCK, 'hi there']);

  assert.equal(cmds.type(['rex:b10c0001', 'tail', '--paste']), 'pasted 4 chars to rex:b10c0001');
  assert.deepEqual(sent.at(-1), ['paste', S1, BLOCK, 'tail']);

  assert.ok(typeof cmds.resend === 'function');
});

// ---- write side ----

const paste = (text) =>
  api('block.event', {
    session_id: S1,
    block_id: BLOCK,
    event: { type: 'paste', payload: { text } },
  });
const enter = [...R, 'send-key', '-s', S1, '-b', BLOCK, 'enter'];
const capture = (screen) => call('rex', [...R, 'capture', '-s', S1, '-b', BLOCK, '--trim'], screen);
const captureVt = (screen, extra = {}) => ({
  ...call('rex', [...R, 'capture', '-s', S1, '-b', BLOCK, '--format=vt', '--trim'], screen),
  ...extra,
});
const COMPOSER = '──────────\n❯ \n──────────\n';

function sendLog(home) {
  const file = join(home, '.local/state/herd/sends.jsonl');

  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test('send on rex pastes, confirms VT composer, presses Enter, and accepts on matching user turn', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const pasted = join(env.home, 'pasted.flag');
  const transcript = join(env.home, `.claude/projects/-fixture-atlas/${A}.jsonl`);
  const turn = {
    parentUuid: 'a1',
    type: 'user',
    sessionId: A,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'deploy now' },
  };
  const calls = [
    ...rexWindowCalls(CLAUDE_PROCESS),
    captureVt('──────────\n❯ deploy now\n──────────\n', { whenExists: pasted }),
    captureVt(COMPOSER),
    {
      ...call('rex', paste('deploy now'), '{}'),
      touch: pasted,
      append: { file: transcript, text: JSON.stringify(turn) + '\n' },
    },
    call('rex', enter, ''),
  ];
  const out = runHerd(env, ['--backend', 'rex', 'send', 'rex:b10c0001', 'deploy', 'now'], {
    calls,
  });

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /^accepted by rex:b10c0001: matching new user turn \[/);
  assert.ok(out.calls.some((c) => c.includes('send-key') && c.includes('enter')));

  const [sent] = sendLog(env.home);

  assert.equal(sent.backend, 'rex');
  assert.equal(sent.session, A);
});

test('send on rex without a receipt says unconfirmed and logs it; it never types twice', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const pasted = join(env.home, 'pasted-hello.flag');
  const submitted = join(env.home, 'submitted-hello.flag');
  const calls = [
    ...rexWindowCalls(CLAUDE_PROCESS),
    captureVt(COMPOSER, { whenExists: submitted }),
    captureVt('──────────\n❯ hello\n──────────\n', { whenExists: pasted }),
    captureVt(COMPOSER),
    { ...call('rex', paste('hello'), '{}'), touch: pasted },
    { ...call('rex', enter, ''), touch: submitted },
  ];
  const out = runHerd(env, ['--backend', 'rex', 'send', 'rex:b10c0001', 'hello'], { calls });

  assert.match(out.stdout, /rex took the paste and Enter; acceptance unconfirmed\. Logged as/);
  assert.equal(out.calls.filter((c) => c.includes('block.event')).length, 1);

  const again = runHerd(env, ['--backend', 'rex', 'send', 'rex:b10c0001', 'hello'], { calls });

  assert.equal(again.status, 1);
  assert.match(again.stdout, /still unconfirmed/);
  assert.ok(!again.calls.some((c) => c.includes('block.event')));
});

test('resend on rex keeps the expected session, and types nothing into another one', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const pasted = join(env.home, 'pasted-expect.flag');
  const submitted = join(env.home, 'submitted-expect.flag');
  const calls = [
    ...rexWindowCalls(CLAUDE_PROCESS),
    captureVt(COMPOSER, { whenExists: submitted }),
    captureVt('──────────\n❯ hello\n──────────\n', { whenExists: pasted }),
    captureVt(COMPOSER),
    { ...call('rex', paste('hello'), '{}'), touch: pasted },
    { ...call('rex', enter, ''), touch: submitted },
  ];
  const rexHerd = (...argv) => runHerd(env, ['--backend', 'rex', ...argv], { calls });
  const pastes = (out) => out.calls.filter((c) => c.includes('block.event')).length;

  const first = rexHerd('send', '--expect-session', A, 'rex:b10c0001', 'hello');

  assert.equal(pastes(first), 1, first.stdout);

  const [sent] = sendLog(env.home);

  assert.equal(sent.expected, A);

  // The block now holds another conversation.
  writeFileSync(
    join(env.home, '.claude/sessions', `${CLAUDE_PID}.json`),
    JSON.stringify({ sessionId: B, cwd: '/fixture/atlas' })
  );

  const again = rexHerd('resend', sent.id);

  assert.equal(again.status, 1);
  assert.match(again.stdout, /could not verify the expected session/);
  assert.equal(pastes(again), 0);
});

test('send on rex refuses a shell, and a composer addressed to a teammate', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const shell = runHerd(env, ['--backend', 'rex', 'send', 'rex:b10c0001', 'hi'], {
    calls: rexWindowCalls(),
  });

  assert.match(shell.stdout, /has no agent running \(zsh in front\); nothing was typed/);

  const mate = '────────── @w21-seg-6 ─\n❯ \x1b[2mMessage @w21-seg-6…\x1b[0m\n───────\n  ◯ main';
  const team = runHerd(env, ['--backend', 'rex', 'send', 'rex:b10c0001', 'hi'], {
    calls: [...rexWindowCalls(CLAUDE_PROCESS), captureVt(mate)],
  });

  assert.match(team.stdout, /addressed to teammate @w21-seg-6/);
  assert.ok(!team.calls.some((c) => c.includes('block.event')));
});

test('send --resume on rex takes no flags from the screen, prompt as an argv element', (t) => {
  const env = replayHome(t);
  const screen = `Resume this session with:\nclaude --model opus --dangerously-skip-permissions --resume ${A}\n% `;
  const argv = ['claude', '--resume', A, 'pick up'];
  const calls = [
    ...rexWindowCalls({
      ...SHELL_PROCESS,
      foreground: { ...SHELL_PROCESS.foreground, cwd: '/fixture/atlas' },
    }),
    capture(screen),
    call(
      'rex',
      [
        ...R,
        'window',
        'new',
        'shell',
        '-s',
        S1,
        '-c',
        '/fixture/atlas',
        '--focus=false',
        '--interactive',
        '--json',
        '--',
        ...argv,
      ],
      {
        window_id: 'window:w9',
        block_ids: ['block:9999aaaa-0000-4000-8000-000000000001'],
      }
    ),
  ];
  const out = runHerd(
    env,
    ['--backend', 'rex', 'send', '--resume', 'rex:b10c0001', 'pick', 'up'],
    { calls },
    { HERD_TEST_RECEIPT_MS: '0' }
  );

  assert.match(out.stdout, /resumed claude .* in rex:9999aaaa; the message is its first prompt/);
  assert.match(out.stdout, /Started without launch flags: no herd snapshot has them/);
});

test('close on rex: status gating (idle allowed; working/unknown need --working), dedupe, hint', (t) => {
  const env = replayHome(t);
  const closeCall = call('rex', api('block.close', { session_id: S1, block_id: BLOCK }), '{}');

  // Unknown status refused without --working; hint carries --backend rex.
  const unknown = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001'], {
    calls: [BOSUN_OFF, ...rexWindowCalls(CLAUDE_PROCESS)],
  });

  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /Rex can't say whether claude-code is working/);
  assert.match(unknown.stdout, /herd --backend rex close --working rex:b10c0001/);

  // Working status refused without --working.
  const working = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001'], {
    calls: [BOSUN_OFF, ...rexWindowCalls(CLAUDE_PROCESS, CLAUDE_WORKING)],
  });

  assert.equal(working.status, 1);
  assert.match(
    working.stdout,
    /refused rex:b10c0001: working; .*herd --backend rex close --working/
  );

  // Idle agent closes directly without --working, and duplicate address forms close only once.
  const idle = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001', `rex:${BLOCK}`], {
    calls: [BOSUN_OFF, ...rexWindowCalls(CLAUDE_PROCESS, CLAUDE_IDLE), closeCall],
  });

  assert.equal(idle.status, 0, idle.stdout + idle.stderr);
  assert.equal(idle.stdout, 'closed: rex:b10c0001 atlas / shell\n');
  assert.equal(idle.calls.filter((c) => JSON.stringify(c).includes('block.close')).length, 1);

  // Unreadable process fails closed.
  const unreadable = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001'], {
    calls: [BOSUN_OFF, ...rexWindowCalls().slice(0, 2)],
  });

  assert.match(
    unreadable.stdout,
    /refused rex:b10c0001: Rex can't say whether its program is working/
  );

  // Dry run and --working.
  const calls = [BOSUN_OFF, ...rexWindowCalls(CLAUDE_PROCESS, CLAUDE_WORKING), closeCall];
  const dry = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001', '--working', '--dry'], {
    calls,
  });
  const done = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001', '--working'], { calls });

  assert.equal(dry.stdout, 'would close: rex:b10c0001 atlas / shell\n');
  assert.ok(!dry.calls.some((c) => JSON.stringify(c).includes('block.close')));
  assert.equal(done.stdout, 'closed: rex:b10c0001 atlas / shell\n');
});

test('close and restore on rex put a tab name with a newline on one line', (t) => {
  const forged = 'closed: rex:ffffffff atlas / build';
  const name = `shell\x1b[2J\n${forged}`;
  const isForged = (text) => text.split('\n').some((line) => line.startsWith(forged));
  const env = replayHome(t);
  const calls = [
    BOSUN_OFF,
    ...rexWindowCalls(CLAUDE_PROCESS, CLAUDE_IDLE).map((c) =>
      JSON.parse(JSON.stringify(c).replaceAll('"label":"shell"', `"label":${JSON.stringify(name)}`))
    ),
  ];
  const dry = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001', '--dry'], { calls });

  assert.match(dry.stdout, /^would close: rex:b10c0001 atlas \/ shell/);
  assert.equal(isForged(dry.stdout), false, dry.stdout);

  const target = rex.restoreTarget({ matches, shellQuote: shownQuote });
  const window = {
    spaces: [
      { name, id: S1 },
      { name, id: 'session:2' },
    ],
  };
  const { skipped } = target.plan([entry(A, name, 'build')], window, new Set());

  assert.match(skipped[0].why, /2 Rex sessions are labeled shell/);
  assert.equal(isForged(skipped[0].why), false);

  const { steps } = target.plan([entry(A, 'atlas', name)], { spaces: [] }, new Set());
  const shown = target.command(steps[0]);

  // One line on screen, and a shell still reads the exact name back.
  assert.doesNotMatch(shown, /\p{Cc}/u);

  const quoted = shownQuote(`${name}\\'`);
  const read = execFileSync('/bin/bash', ['-c', `printf %s ${quoted}`], { encoding: 'utf8' });

  assert.equal(read, `${name}\\'`);
});

test('close on rex enforces Bosun guard (rex:block:, unknown, missing, and Herdr cross-backend)', (t) => {
  const env = replayHome(t);
  const closeCall = call('rex', api('block.close', { session_id: S1, block_id: BLOCK }), '{}');

  const bosunUnknown = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001'], {
    calls: [call('protect-hook', [], { phase: 'unknown' })],
  });

  assert.equal(bosunUnknown.status, 1);
  assert.match(bosunUnknown.stdout, /refused: cannot tell which sessions are in use/);

  const bosunOnBlock = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001', '--working'], {
    calls: [
      call('protect-hook', [], {
        phase: 'on',
        session: { pane_id: `rex:${BLOCK}`, session_id: A },
      }),
      ...rexWindowCalls(SHELL_PROCESS),
    ],
  });

  assert.equal(bosunOnBlock.status, 1);
  assert.match(bosunOnBlock.stdout, /refused rex:b10c0001: in use \(protect hook\)/);

  const bosunMissingRex = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001'], {
    calls: [
      call('protect-hook', [], {
        phase: 'on',
        session: { pane_id: `rex:${BLOCK2}`, session_id: B },
      }),
      ...rexWindowCalls(SHELL_PROCESS),
    ],
  });

  assert.equal(bosunMissingRex.status, 1);
  assert.match(bosunMissingRex.stdout, /cannot find the in-use session's pane in this window/);

  // Bosun on a Herdr pane (`t7`) does NOT block closing an unrelated Rex pane.
  const bosunOnHerdr = runHerd(env, ['--backend', 'rex', 'close', 'rex:b10c0001'], {
    calls: [
      call('protect-hook', [], {
        phase: 'on',
        session: { pane_id: 't7', session_id: B },
      }),
      ...rexWindowCalls(SHELL_PROCESS),
      closeCall,
    ],
  });

  assert.equal(bosunOnHerdr.status, 0, bosunOnHerdr.stdout + bosunOnHerdr.stderr);
  assert.equal(bosunOnHerdr.stdout, 'closed: rex:b10c0001 atlas / shell\n');
});

test('close on rex refuses its own pane', (t) => {
  const env = replayHome(t);
  const out = runHerd(
    env,
    ['--backend', 'rex', 'close', 'rex:b10c0001'],
    { calls: [BOSUN_OFF, ...rexWindowCalls()] },
    { REX_BLOCK: BLOCK }
  );

  assert.match(out.stdout, /refused rex:b10c0001: that's this session/);
});

test('focus on rex skips process calls, treats omitted connection_state as connected, wraps exit 4', (t) => {
  const env = replayHome(t);
  const viewOnly = rexWindowCalls().slice(0, 2);
  const apps = (clients) => call('rex', api('client.list', { kinds: ['app'] }), { clients });
  const show = api('client.perform', {
    client_id: 'client:0',
    action: 'session.select',
    args: { session_id: S1 },
  });
  const focusBlock = api('session.focus_block', { session_id: S1, block_id: BLOCK });

  // Omitted connection_state counts as connected per rev 31 schema.
  const ok = runHerd(env, ['--backend', 'rex', 'focus', 'rex:b10c0001'], {
    calls: [
      ...viewOnly,
      apps([{ client_id: 'client:0' }]),
      call('rex', show, '{}'),
      call('rex', focusBlock, '{}'),
    ],
  });

  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout, 'showing rex:b10c0001\n');
  assert.ok(!ok.calls.some((c) => JSON.stringify(c).includes('block.method')));

  // Nil clients slice -> 0 apps -> exit 3.
  const none = runHerd(env, ['--backend', 'rex', 'focus', 'rex:b10c0001'], {
    calls: [...viewOnly, apps(null)],
  });

  assert.equal(none.status, 3);
  assert.match(none.stdout, /0 Rex apps connected/);

  const two = runHerd(env, ['--backend', 'rex', 'focus', 'rex:b10c0001'], {
    calls: [
      ...viewOnly,
      apps([
        { client_id: 'client:0', connection_state: 'connected' },
        { client_id: 'client:1', connection_state: 'connected' },
      ]),
    ],
  });

  assert.equal(two.status, 3);
  assert.match(two.stdout, /not supported on rex right now \(2 Rex apps connected/);

  const refused = runHerd(env, ['--backend', 'rex', 'focus', 'rex:b10c0001'], {
    calls: [
      ...viewOnly,
      apps([{ client_id: 'client:0', connection_state: 'connected' }]),
      { bin: 'rex', args: show, stdout: '', stderr: 'refused: Remote Control is off', status: 1 },
    ],
  });

  assert.equal(refused.status, 3);
  assert.match(refused.stdout, /Rex\.app refused: refused: Remote Control is off/);
  assert.ok(!refused.calls.some((c) => JSON.stringify(c).includes('session.focus_block')));

  // Exit 4 on client.list -> BackendDown exit 5.
  const down = runHerd(env, ['--backend', 'rex', 'focus', 'rex:b10c0001'], {
    calls: [
      ...viewOnly,
      {
        bin: 'rex',
        args: api('client.list', { kinds: ['app'] }),
        stdout: '',
        stderr: 'no Rex server is running',
        status: 4,
      },
    ],
  });

  assert.equal(down.status, 5);
});

test('tidy on rex reads window once, wires inUse, exits 0 on clean plan; --apply refuses', (t) => {
  const env = replayHome(t);
  const plan = runHerd(env, ['--backend', 'rex', 'tidy'], {
    calls: [BOSUN_OFF, ...rexWindowCalls(CLAUDE_PROCESS)],
  });

  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  assert.match(plan.stdout, /which tab its app shows/);
  assert.equal(
    plan.calls.filter((c) => JSON.stringify(c).includes('session.list')).length,
    1,
    'tidy must only read the Rex window once'
  );

  const badBosun = runHerd(env, ['--backend', 'rex', 'tidy'], {
    calls: [call('protect-hook', [], { phase: 'unknown' }), ...rexWindowCalls(CLAUDE_PROCESS)],
  });

  assert.equal(badBosun.status, 1);

  const apply = runHerd(env, ['--backend', 'rex', 'tidy', '--apply'], { calls: [] });

  assert.equal(apply.status, 3);
  assert.match(apply.stdout, /herd tidy --apply: not supported on rex/);
  assert.deepEqual(apply.calls, []);
});

test('away on rex is not supported, and nothing is called', (t) => {
  const env = replayHome(t);
  const out = runHerd(env, ['--backend', 'rex', 'away', 'rex:b10c0001'], { calls: [] });

  assert.equal(out.status, 3);
  assert.deepEqual(out.calls, []);
});

test('send on rex refuses when no Claude input box shows (a prompt may be open)', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  const prompt = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n';
  const out = runHerd(env, ['--backend', 'rex', 'send', 'rex:b10c0001', 'hi'], {
    calls: [...rexWindowCalls(CLAUDE_PROCESS), captureVt(prompt)],
  });

  assert.equal(out.status, 1);
  assert.match(out.stdout, /shows no Claude input box/);
  assert.ok(!out.calls.some((c) => c.includes('block.event')));
});

test('CLI subprocess routes get, keys, type, and resend on --backend rex', (t) => {
  const env = replayHome(t);

  seedClaude(env.home);

  // get --json (live + not_found exit 1)
  const got = runHerd(env, ['--backend', 'rex', 'get', 'rex:b10c0001', '--json'], {
    calls: rexWindowCalls(CLAUDE_PROCESS, CLAUDE_CHILD_BLOCKED),
  });

  assert.equal(got.status, 0, got.stdout + got.stderr);
  assert.equal(JSON.parse(got.stdout).status.kind, 'permission');

  const gone = runHerd(env, ['--backend', 'rex', 'get', 'rex:ffffffff', '--json'], {
    calls: rexWindowCalls().slice(0, 2),
  });

  assert.equal(gone.status, 1);
  assert.equal(JSON.parse(gone.stdout).error, 'not_found');

  // keys (normalizes return -> enter, down -> [ArrowDown])
  const keysOut = runHerd(env, ['--backend', 'rex', 'keys', 'rex:b10c0001', 'down', 'return'], {
    calls: [
      ...rexWindowCalls().slice(0, 2),
      call('rex', [...R, 'send-key', '-s', S1, '-b', BLOCK, '[ArrowDown]', 'enter'], ''),
    ],
  });

  assert.equal(keysOut.status, 0, keysOut.stdout + keysOut.stderr);
  assert.equal(keysOut.stdout, 'sent 2 keys to rex:b10c0001\n');

  // type (raw block.method write with args: { data }, plus --paste)
  const typeOut = runHerd(env, ['--backend', 'rex', 'type', 'rex:b10c0001', '/clear'], {
    calls: [
      ...rexWindowCalls().slice(0, 2),
      call(
        'rex',
        api('block.method', {
          session_id: S1,
          block_id: BLOCK,
          method: 'write',
          args: { data: '/clear' },
        }),
        { bytes_written: 6 }
      ),
    ],
  });

  assert.equal(typeOut.status, 0, typeOut.stdout + typeOut.stderr);
  assert.equal(typeOut.stdout, 'typed 6 chars to rex:b10c0001\n');

  const pasteTypeOut = runHerd(
    env,
    ['--backend', 'rex', 'type', 'rex:b10c0001', '--paste', 'hi there'],
    {
      calls: [...rexWindowCalls().slice(0, 2), call('rex', paste('hi there'), '{}')],
    }
  );

  assert.equal(pasteTypeOut.status, 0, pasteTypeOut.stdout + pasteTypeOut.stderr);
  assert.equal(pasteTypeOut.stdout, 'pasted 8 chars to rex:b10c0001\n');

  // resend through --backend rex (with failed send seeded in outbox)
  const stateDir = join(env.home, '.local/state/herd');

  mkdirSync(join(stateDir, 'texts'), { recursive: true });
  writeFileSync(join(stateDir, 'texts/s-rex-1.txt'), 'retry me');
  writeFileSync(
    join(stateDir, 'sends.jsonl'),
    [
      JSON.stringify({
        event: 'send',
        id: 's-rex-1',
        at: '2026-12-07T00:00:00.000Z',
        state: 'sent',
        backend: 'rex',
        target: 'rex:b10c0001',
        sha: 'abc',
        preview: 'retry me',
        chars: 8,
      }),
      JSON.stringify({
        event: 'state',
        id: 's-rex-1',
        at: '2026-12-07T00:15:00.000Z',
        state: 'lost',
        evidence: 'timeout',
      }),
    ].join('\n') + '\n'
  );

  // Cross-backend resend from Herdr refuses exit 6.
  const wrongBackend = runHerd(env, ['resend', 's-rex-1'], { calls: [] });

  assert.equal(wrongBackend.status, 6);

  // Resend on Rex with --to before <id> succeeds via strict VT paste confirmation.
  const resentFlag = join(env.home, 'resent.flag');
  const transcript = join(env.home, `.claude/projects/-fixture-atlas/${A}.jsonl`);
  const turn = {
    parentUuid: 'r1',
    type: 'user',
    sessionId: A,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'retry me' },
  };
  const resendOut = runHerd(
    env,
    ['--backend', 'rex', 'resend', '--to', 'rex:b10c0001', 's-rex-1'],
    {
      calls: [
        ...rexWindowCalls(CLAUDE_PROCESS),
        captureVt('──────────\n❯ retry me\n──────────\n', { whenExists: resentFlag }),
        captureVt(COMPOSER),
        {
          ...call('rex', paste('retry me'), '{}'),
          touch: resentFlag,
          append: { file: transcript, text: JSON.stringify(turn) + '\n' },
        },
        call('rex', enter, ''),
      ],
    }
  );

  assert.equal(resendOut.status, 0, resendOut.stdout + resendOut.stderr);
  assert.match(resendOut.stdout, /^accepted by rex:b10c0001: matching new user turn \[/);
  assert.equal(sendLog(env.home).find((r) => r.resendOf === 's-rex-1')?.backend, 'rex');
});

test('close on rex does not confuse sibling UUIDv7 blocks under Bosun guard', (t) => {
  const env = replayHome(t);
  const b1 = 'block:abcde123-36df-7000-8000-000000000001';
  const b2 = 'block:abcde123-371e-7000-8000-000000000002';
  const calls = [
    call('protect-hook', [], {
      phase: 'on',
      session: { pane_id: `rex:${b1}`, session_id: A },
    }),
    call('rex', [...R, 'api', 'call', 'session.list'], {
      sessions: [{ session_id: S1, label: 'atlas' }],
    }),
    call(
      'rex',
      [...R, 'api', 'call', '-s', S1, 'session.view'],
      view('atlas', [
        { block_id: b1, label: 'bosun' },
        { block_id: b2, label: 'sibling' },
      ])
    ),
    call(
      'rex',
      api('block.method', { session_id: S1, block_id: b1, method: 'process' }),
      SHELL_PROCESS
    ),
    call(
      'rex',
      api('block.method', { session_id: S1, block_id: b2, method: 'process' }),
      SHELL_PROCESS
    ),
    call(
      'rex',
      api('block.method', { session_id: S1, block_id: b1, method: 'program_status' }),
      EMPTY_STATUS
    ),
    call(
      'rex',
      api('block.method', { session_id: S1, block_id: b2, method: 'program_status' }),
      EMPTY_STATUS
    ),
    call('rex', api('block.close', { session_id: S1, block_id: b2 }), '{}'),
  ];
  const out = runHerd(env, ['--backend', 'rex', 'close', 'rex:abcde123-37'], { calls });

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(out.stdout, 'closed: rex:abcde123-37 atlas / shell\n');
});

test('ls on rex writes rows-rex.json cache and prints outside live Claude note once', (t) => {
  const env = replayHome(t);
  const sessions = join(env.home, '.claude/sessions');

  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(sessions, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: B, cwd: '/fixture/other' })
  );

  const out = runHerd(
    env,
    ['--backend', 'rex', 'ls'],
    { calls: rexWindowCalls(SHELL_PROCESS) },
    { HERD_ROWS_MS: '60000' }
  );

  assert.equal(out.status, 0, out.stdout + out.stderr);

  const noteMatches = out.stdout.match(/note: 1 live Claude session not in rex/g) ?? [];

  assert.equal(noteMatches.length, 1, out.stdout);

  const cached = JSON.parse(readFileSync(join(env.home, '.cache/herd/rows-rex.json'), 'utf8'));

  assert.ok(Array.isArray(cached.rows));
  assert.equal(cached.rows.length, 1);

  // Second call hits rows-rex.json without invoking rex!
  const hit = runHerd(env, ['--backend', 'rex', 'ls'], { calls: [] }, { HERD_ROWS_MS: '60000' });

  assert.equal(hit.status, 0, hit.stdout + hit.stderr);
  assert.deepEqual(hit.calls, []);
  assert.equal((hit.stdout.match(/note: 1 live Claude session not in rex/g) ?? []).length, 1);
});

test('restore into rex leaves out a codex session: herd cannot rule out it running elsewhere', (t) => {
  const env = replayHome(t);
  const dir = join(env.home, '.local/state/herd/snapshots');
  const codex = { ...entry(B, 'atlas', 'cx'), program: 'codex', argv: ['codex', 'resume', B] };

  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, '2026-11-30T11-00-00Z.json'),
    JSON.stringify({ taken: '2026-11-30T11-00-00Z', entries: [codex], skipped: [] })
  );

  const out = runHerd(env, ['--backend', 'rex', 'restore'], { calls: rexWindowCalls() });

  assert.match(out.stdout, /skip atlas \/ cx: codex keeps no per-process session record/);
});

test('missing transcript hints stay on Rex and lead to a readable screen', (t) => {
  const env = replayHome(t);
  const address = 'rex:b10c0001';
  const fixture = { calls: [...rexWindowCalls(CLAUDE_PROCESS), capture('a live screen')] };

  for (const [op, next] of [
    ['last', 'read'],
    ['deep', 'last'],
  ]) {
    const out = runHerd(env, ['--backend', 'rex', op, address], fixture);

    assert.equal(out.status, 0, out.stdout);
    assert.ok(out.stdout.includes(`herd --backend rex ${next} ${address}`), out.stdout);
  }

  const screen = runHerd(env, ['--backend', 'rex', 'read', address], fixture);

  assert.match(screen.stdout, /a live screen/);
});
