// Tests for Phase 1 & 3 seam verbs (self, get, keys, type, read --lines/--json), Bosun
// cross-backend ids, per-backend row cache, recent fallback when Herdr is down, and search map.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BackendDown, EXIT } from '../src/backend.mjs';
import { normalizeHerdrKey, textToHerdrKeys } from '../src/backends/herdr.mjs';
import { t3Commands } from '../src/commands-t3.mjs';
import { ancestorsOf, selfCommand } from '../src/self.mjs';
import { protectedIdsOf } from '../src/hooks.mjs';
import { otherLiveClaudeNote } from '../src/history.mjs';
import { liveClaudeSessions } from '../src/liveness.mjs';
import { call, replayHome, runHerd } from './fixtures/replay-env.mjs';

const HERD = fileURLToPath(new URL('../src/herd.mjs', import.meta.url));
const S1 = 'aaaaaaaa-1111-4222-8333-444444444444';
const S2 = 'bbbbbbbb-1111-4222-8333-444444444444';
const BLOCK = 'block:b10c0001-0000-4000-8000-000000000001';

// ---- herd self (4 Gate 1 spawn cases + unreachable + wrongBackend) ----

function makeTree(map) {
  return (pid) => map[pid] ?? 1;
}

test('ancestorsOf walks ppid chain excluding PID 1 and guarding cycles', () => {
  const tree = makeTree({ 500: 400, 400: 300, 300: 1 });

  assert.deepEqual([...ancestorsOf(500, tree)], [500, 400, 300]);

  const cycle = makeTree({ 10: 20, 20: 10 });

  assert.deepEqual([...ancestorsOf(10, cycle)], [10, 20]);
});

test('herd self Gate 1 case 1: Herdr->Rex returns rex when only Rex block is an ancestor', async () => {
  let err = '';
  const io = {
    env: { HC_TERMINAL_ID: 't7', REX_BLOCK: BLOCK },
    startPid: () => 500,
    parentOf: makeTree({ 500: 400, 400: 200, 200: 1 }),
    herdrPids: () => ({ ok: true, address: 't7', pids: [999] }),
    rexPids: () => ({ ok: true, address: 'rex:b10c0001', pids: [200] }),
    stderr: (m) => (err += m),
  };

  process.exitCode = 0;
  const json = await selfCommand(['--json'], { name: 'herdr', how: 'default' }, io);
  const plain = await selfCommand([], { name: 'herdr', how: '/cfg' }, io);

  assert.equal(err, '');
  assert.equal(process.exitCode, 0);
  assert.deepEqual(JSON.parse(json), { backend: 'rex', address: 'rex:b10c0001', pid: 200 });
  assert.equal(plain, 'rex:b10c0001');
});

test('herd self Gate 1 case 2: Rex->Herdr returns herdr when only Herdr terminal is an ancestor', async () => {
  let err = '';
  const io = {
    env: { HC_TERMINAL_ID: 'hc:t7', REX_BLOCK: BLOCK },
    startPid: () => 500,
    parentOf: makeTree({ 500: 300, 300: 1 }),
    herdrPids: () => ({ ok: true, address: 't7', pids: [300] }),
    rexPids: () => ({ ok: true, address: 'rex:b10c0001', pids: [888] }),
    stderr: (m) => (err += m),
  };

  process.exitCode = 0;
  const out = await selfCommand(['--json'], { name: 'rex', how: '/cfg' }, io);

  assert.equal(err, '');
  assert.deepEqual(JSON.parse(out), { backend: 'herdr', address: 't7', pid: 300 });
});

test('herd self Gate 1 case 3: both ancestors (Rex-in-Herdr) or neither refuses with exit 1', async () => {
  let bothErr = '';
  const bothIo = {
    env: { HC_TERMINAL_ID: 't7', REX_BLOCK: BLOCK },
    startPid: () => 500,
    parentOf: makeTree({ 500: 400, 400: 200, 200: 1 }),
    herdrPids: () => ({ ok: true, address: 't7', pids: [200] }),
    rexPids: () => ({ ok: true, address: 'rex:b10c0001', pids: [400] }),
    stderr: (m) => (bothErr += m),
  };

  process.exitCode = 0;
  const both = await selfCommand([], { name: 'herdr', how: 'default' }, bothIo);

  assert.equal(both, null);
  assert.equal(process.exitCode, 1);
  assert.match(bothErr, /ambiguous/);

  let noneErr = '';
  const noneIo = {
    ...bothIo,
    herdrPids: () => ({ ok: true, address: 't7', pids: [777] }),
    rexPids: () => ({ ok: true, address: 'rex:b10c0001', pids: [888] }),
    stderr: (m) => (noneErr += m),
  };

  process.exitCode = 0;
  const none = await selfCommand([], { name: 'herdr', how: 'default' }, noneIo);

  assert.equal(none, null);
  assert.equal(process.exitCode, 1);
  assert.match(noneErr, /ancestry/);
  process.exitCode = 0;
});

test('herd self Gate 1 case 4: clean shell with neither env var refuses with exit 1', async () => {
  let err = '';

  process.exitCode = 0;
  const out = await selfCommand(
    [],
    { name: 'herdr', how: 'default' },
    {
      env: {},
      startPid: () => 500,
      herdrPids: () => {
        throw new Error('should not query');
      },
      rexPids: () => {
        throw new Error('should not query');
      },
      stderr: (m) => (err += m),
    }
  );

  assert.equal(out, null);
  assert.equal(process.exitCode, 1);
  assert.match(err, /neither HC_TERMINAL_ID nor REX_BLOCK/);
  process.exitCode = 0;
});

test('herd self fails with exit 5 when a claimed backend is down (never falls through)', async () => {
  const hcDown = {
    env: { HC_TERMINAL_ID: 't7', REX_BLOCK: BLOCK },
    startPid: () => 500,
    parentOf: makeTree({ 500: 200, 200: 1 }),
    herdrPids: () => {
      throw new BackendDown('herdr', 'socket unavailable');
    },
    rexPids: () => ({ ok: true, address: 'rex:b10c0001', pids: [200] }),
    stderr: () => {},
  };

  await assert.rejects(selfCommand([], { name: 'herdr', how: 'default' }, hcDown), {
    code: EXIT.down,
  });

  const rexDown = {
    ...hcDown,
    herdrPids: () => ({ ok: true, address: 't7', pids: [200] }),
    rexPids: () => {
      throw new BackendDown('rex', 'no server');
    },
  };

  await assert.rejects(selfCommand([], { name: 'herdr', how: 'default' }, rexDown), {
    code: EXIT.down,
  });
});

test('herd self rejects explicit --backend disagreeing with verified owner (exit 6)', async () => {
  const io = {
    env: { HC_TERMINAL_ID: 't7' },
    startPid: () => 500,
    parentOf: makeTree({ 500: 300, 300: 1 }),
    herdrPids: () => ({ ok: true, address: 't7', pids: [300] }),
    rexPids: () => ({ ok: false, gone: true }),
    stderr: () => {},
  };

  await assert.rejects(selfCommand([], { name: 'rex', how: '--backend' }, io), {
    code: EXIT.wrongBackend,
  });
});

test('herd self CLI resolves live Herdr ancestor pid end-to-end', (t) => {
  const env = replayHome(t);
  const calls = [
    call('hc', ['get', 't7', '--json'], {
      address: 't7',
      state: 'live',
      pid: process.pid,
      foreground: { pid: process.pid, argv: ['node'], cwd: '/tmp' },
    }),
  ];
  const out = runHerd(env, ['self', '--json'], { calls }, { HC_TERMINAL_ID: 't7', REX_BLOCK: '' });

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { backend: 'herdr', address: 't7', pid: process.pid });

  const mismatch = runHerd(
    env,
    ['--backend', 'rex', 'self'],
    { calls },
    { HC_TERMINAL_ID: 't7', REX_BLOCK: '' }
  );

  assert.equal(mismatch.status, EXIT.wrongBackend);
});

// ---- herd get ----

test('herd get --json returns normalized shape, handles not_found (exit 1) and down (exit 5)', (t) => {
  const env = replayHome(t);
  const detail = {
    address: 't7',
    state: 'live',
    foreground: { pid: 1234, argv: ['claude', '--model', 'opus'], cwd: '/proj/atlas' },
    status: { state: 'working', kind: null, app: 'claude-code', title: 'fix', msg: 'running' },
    labels: { 'herdr.space': 'sp1', where: 'atlas: build' },
    records: { 'sub/1': { state: 'blocked', kind: 'permission' } },
  };
  const ok = runHerd(env, ['get', 'hc:t7', '--json'], {
    calls: [call('hc', ['get', 't7', '--json'], detail)],
  });

  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), {
    backend: 'herdr',
    address: 't7',
    state: 'live',
    foreground: { pid: 1234, argv: ['claude', '--model', 'opus'], cwd: '/proj/atlas' },
    status: { state: 'working', kind: null, app: 'claude-code', title: 'fix', msg: 'running' },
    statusKnown: true,
    space: 'atlas',
    tab: 'build',
    records: { 'sub/1': { state: 'blocked', kind: 'permission' } },
  });

  const missing = runHerd(env, ['get', 't99', '--json'], {
    calls: [
      {
        bin: 'hc',
        args: ['get', 't99', '--json'],
        stdout: '',
        stderr: JSON.stringify({ error: { kind: 'not_found', message: 'no terminal "t99"' } }),
        status: 3,
      },
    ],
  });

  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout), { error: 'not_found', address: 't99' });
  assert.match(missing.stderr, /not found: t99/);

  const down = runHerd(env, ['get', 't7', '--json'], {
    calls: [
      {
        bin: 'hc',
        args: ['get', 't7', '--json'],
        stdout: '',
        stderr: JSON.stringify({ error: { kind: 'unavailable', message: 'core down' } }),
        status: 5,
      },
    ],
  });

  assert.equal(down.status, EXIT.down);
  assert.match(down.stdout, /herdr is not running or unreadable/);
});

// ---- herd keys & herd type ----

test('herd keys normalizes key names and rejects empty key list with exit 2', (t) => {
  assert.equal(normalizeHerdrKey('escape'), 'esc');
  assert.equal(normalizeHerdrKey('return'), 'enter');
  assert.equal(normalizeHerdrKey('bs'), 'backspace');
  assert.equal(normalizeHerdrKey('[ArrowDown]'), 'down');
  assert.equal(normalizeHerdrKey('[ArrowUp]'), 'up');
  assert.equal(normalizeHerdrKey('[ArrowLeft]'), 'left');
  assert.equal(normalizeHerdrKey('[ArrowRight]'), 'right');
  assert.equal(normalizeHerdrKey('G'), 'G');

  const env = replayHome(t);
  const bad = runHerd(env, ['keys', 't7'], { calls: [] });

  assert.equal(bad.status, 2);

  const ok = runHerd(env, ['keys', 'hc:t7', 'escape', '[ArrowDown]', 'return'], {
    calls: [call('hc', ['keys', '--', 't7', 'esc', 'down', 'enter'], '')],
  });

  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /sent 3 keys to t7/);
});

test('herd type sends raw unwrapped keys without auto-Enter, scrubs env, and never logs to outbox', (t) => {
  assert.deepEqual(textToHerdrKeys('/clear hi\t'), [
    '/',
    'c',
    'l',
    'e',
    'a',
    'r',
    'space',
    'h',
    'i',
    'tab',
  ]);
  assert.throws(() => textToHerdrKeys('bad\x07bell'), { code: EXIT.unsupported });

  const home = mkdtempSync(join(tmpdir(), 'herd-type-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const bin = join(home, 'bin');
  const dump = join(home, 'dump.json');

  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'hc'),
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({
  args: process.argv.slice(2),
  HC_TERMINAL_ID: process.env.HC_TERMINAL_ID ?? null,
  HC_SCOPE: process.env.HC_SCOPE ?? null,
}));
`,
    { mode: 0o755 }
  );

  const res = spawnSync(process.execPath, [HERD, 'type', 'hc:t7', '/clear'], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      HERD_NO_VERIFY: '1',
      HC_TERMINAL_ID: 't99',
      HC_SCOPE: 'scope-1',
    },
  });

  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(JSON.parse(readFileSync(dump, 'utf8')), {
    args: ['keys', '--', 't7', '/', 'c', 'l', 'e', 'a', 'r'],
    HC_TERMINAL_ID: null,
    HC_SCOPE: null,
  });
  assert.equal(existsSync(join(home, '.local/state/herd/sends.jsonl')), false);

  const paste = spawnSync(process.execPath, [HERD, 'type', 't7', '--paste', 'hello'], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, HERD_NO_VERIFY: '1' },
  });

  assert.equal(paste.status, EXIT.unsupported);
  assert.match(paste.stdout, /not supported on herdr/);

  // `--paste` inside message text is never stripped or treated as an option.
  const literalPaste = spawnSync(process.execPath, [HERD, 'type', 't7', 'hi', '--paste'], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, HERD_NO_VERIFY: '1' },
  });

  assert.equal(literalPaste.status, 0, literalPaste.stdout + literalPaste.stderr);
  assert.deepEqual(JSON.parse(readFileSync(dump, 'utf8')).args, [
    'keys',
    '--',
    't7',
    'h',
    'i',
    'space',
    '-',
    '-',
    'p',
    'a',
    's',
    't',
    'e',
  ]);
});

// ---- herd read --lines & --json ----

test('herd read supports --lines, --json, hc: prefix, and fixes slice(-0) / NaN', (t) => {
  const env = replayHome(t);
  const calls = [
    call('hc', ['read', 't1'], 'a\nb\nc\n'),
    call('hc', ['read', '--lines', '0', 't1'], 'visible 1\nvisible 2\n'),
  ];
  const zero = runHerd(env, ['read', 't1', '0'], { calls });

  assert.equal(zero.status, 0);
  assert.equal(zero.stdout, '\n');

  const vis = runHerd(env, ['read', 'hc:t1', '--lines', '0', '--json'], { calls });

  assert.equal(vis.status, 0, vis.stdout + vis.stderr);
  assert.deepEqual(JSON.parse(vis.stdout), {
    backend: 'herdr',
    address: 't1',
    text: 'visible 1\nvisible 2',
    lines: 2,
  });

  const bad = runHerd(env, ['read', 't1', 'notanumber'], { calls });

  assert.equal(bad.status, 2);
});

// ---- protectedIdsOf ----

test('protectedIdsOf includes stripped block:<uuid> for rex:block: and reports paneBackend', () => {
  const rex = protectedIdsOf({
    phase: 'on',
    session: { pane_id: `rex:${BLOCK}`, session_id: S1 },
  });

  assert.deepEqual(rex, { ok: true, ids: [`rex:${BLOCK}`, BLOCK, S1], paneBackend: 'rex' });

  const hc = protectedIdsOf({
    phase: 'on',
    session: { pane_id: 'hc:t5', session_id: S1 },
  });

  assert.deepEqual(hc, { ok: true, ids: ['hc:t5', 't5', S1], paneBackend: 'herdr' });

  const t3 = protectedIdsOf({
    phase: 'on',
    session: { pane_id: 't3:abcd1234', session_id: null },
  });

  assert.deepEqual(t3, { ok: true, ids: ['t3:abcd1234'], paneBackend: 't3' });
});

// ---- recent fallback when Herdr is down & Rex exclusion ----

test('herd recent falls back to disk when hc is down and excludes live Rex paths on --backend rex', (t) => {
  const env = replayHome(t);
  const proj = join(env.home, '.claude/projects/-fixture');
  const p1 = join(proj, `${S1}.jsonl`);
  const p2 = join(proj, `${S2}.jsonl`);

  mkdirSync(proj, { recursive: true });
  writeFileSync(
    p1,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'first' } })}\n`
  );
  writeFileSync(
    p2,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'second' } })}\n`
  );

  // Seed fresh Rex cache claiming S1 is live in rex:b10c0001.
  mkdirSync(join(env.home, '.cache/herd'), { recursive: true });
  writeFileSync(
    join(env.home, '.cache/herd/rows-rex.json'),
    JSON.stringify({ at: Date.now(), rows: [{ address: 'rex:b10c0001', session: S1, path: p1 }] })
  );

  const hcDown = [
    { bin: 'hc', args: ['ls', '--all', '--json'], stdout: '', stderr: 'down', status: 5 },
  ];
  const herdrRecent = runHerd(env, ['recent', '5'], { calls: hcDown });

  assert.equal(herdrRecent.status, 0, herdrRecent.stdout + herdrRecent.stderr);
  assert.match(herdrRecent.stdout, /aaaaaaaa/);
  assert.match(herdrRecent.stdout, /bbbbbbbb/);

  // Rex recent uses cached rows-rex.json, skips hc entirely, and excludes S1.
  const rexRecent = runHerd(
    env,
    ['--backend', 'rex', 'recent', '5'],
    { calls: [] },
    { HERD_ROWS_MS: '60000' }
  );

  assert.equal(rexRecent.status, 0, rexRecent.stdout + rexRecent.stderr);
  assert.doesNotMatch(rexRecent.stdout, /aaaaaaaa/);
  assert.match(rexRecent.stdout, /bbbbbbbb/);
  assert.ok(!rexRecent.calls.some((c) => c[0] === 'hc'));
});

test('herd --backend rex search maps live Rex session IDs from rows-rex.json cache', (t) => {
  const env = replayHome(t);
  const proj = join(env.home, '.claude/projects/-fixture');
  const p1 = join(proj, `${S1}.jsonl`);

  mkdirSync(proj, { recursive: true });
  writeFileSync(
    p1,
    `${JSON.stringify({
      parentUuid: null,
      type: 'user',
      sessionId: S1,
      timestamp: '2026-12-07T10:00:00.000Z',
      message: { role: 'user', content: 'unique-rex-search-needle' },
    })}\n`
  );
  mkdirSync(join(env.home, '.cache/herd'), { recursive: true });
  writeFileSync(
    join(env.home, '.cache/herd/rows-rex.json'),
    JSON.stringify({ at: Date.now(), rows: [{ address: 'rex:b10c0001', session: S1, path: p1 }] })
  );

  const out = runHerd(
    env,
    ['--backend', 'rex', 'search', 'unique-rex-search-needle'],
    { calls: [] },
    { HERD_ROWS_MS: '60000' }
  );

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /^rex:b10c0001\s+claude/m);
});

// ---- t3 ls --old --json ----

test('t3 ls --old --json prints valid JSON []', async () => {
  const io = { rows: async () => [] };
  const shared = {
    flags: (argv) => ({
      has: (f) => argv.includes(f),
      rest: argv.filter((a) => !a.startsWith('--')),
    }),
  };
  const out = await t3Commands(shared, io).ls(['--old', '--json']);

  assert.equal(out, '[]');
});

// ---- liveClaudeSessions(null) & otherLiveClaudeNote ----

test('liveClaudeSessions(null) returns all live Claude sessions and otherLiveClaudeNote counts outside rows', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'herd-live-all-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sessions'), { recursive: true });
  writeFileSync(join(root, 'sessions/101.json'), JSON.stringify({ sessionId: S1 }));
  writeFileSync(join(root, 'sessions/102.json'), JSON.stringify({ sessionId: S2 }));

  const all = liveClaudeSessions(null, { roots: [root], alive: () => true });

  assert.equal(all.size, 2);

  const note = otherLiveClaudeNote([{ session: S1 }], 'rex', { roots: [root], alive: () => true });

  assert.equal(note, 'note: 1 live Claude session not in rex');

  const none = otherLiveClaudeNote([{ session: S1 }, { session: S2 }], 'rex', {
    roots: [root],
    alive: () => true,
  });

  assert.equal(none, null);
});

// ---- herd --help ----

test('herd --help prints updated usage including seam verbs', (t) => {
  const env = replayHome(t);
  const out = runHerd(env, ['--help'], { calls: [] });

  assert.equal(out.status, 0);
  assert.match(out.stdout, /herd self \[--json\]/);
  assert.match(out.stdout, /herd get <t> \[--json\]/);
  assert.match(out.stdout, /herd keys <t>/);
  assert.match(out.stdout, /herd type <t>/);
});
