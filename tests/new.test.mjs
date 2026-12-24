import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HERDR_ENV_STRIP, REX_ENV_STRIP } from '../src/backends/rex.mjs';
import {
  commandBin,
  newOnRex,
  parseNew,
  promptArgs,
  scrubEnvArgv,
  waitForAgent,
} from '../src/new.mjs';
import { shellQuote } from '../src/snapshot.mjs';
import { call, replayHome, runHerd } from './fixtures/replay-env.mjs';

const R = ['--autostart=false'];
const SCRUB_REX = ['env', ...REX_ENV_STRIP.flatMap((v) => ['-u', v])];
const SCRUB_HERDR = ['env', ...HERDR_ENV_STRIP.flatMap((v) => ['-u', v])];

function project(env, name = 'atlas') {
  const dir = join(env.home, name);

  mkdirSync(dir, { recursive: true });

  return realpathSync(dir);
}

const guardCall = (folder, argv, verdict = 'PASS\n') =>
  call(
    'spawn-guard',
    [
      '--check',
      ['herdr-app', 'do', 'tab.new', '--folder', folder, ...argv].map(shellQuote).join(' '),
    ],
    verdict
  );

const herdrWindow = (spaces) => [
  call('hc', ['ls', '--json'], { terminals: [] }),
  call('herdr-app', ['ls'], { spaces }),
];

test('parseNew: folder, options, flags, validation, and the agent after --', (t) => {
  const env = replayHome(t);
  const folder = project(env);

  assert.deepEqual(parseNew([folder]), {
    folder,
    space: 'atlas',
    spaceExplicit: false,
    like: null,
    name: null,
    task: null,
    waitAgent: null,
    focus: false,
    json: false,
    argv: ['claude'],
  });

  const rich = parseNew([
    folder,
    '--like',
    'rex:abcd1234',
    '--name',
    'x',
    '--task',
    'go',
    '--wait-agent',
    'claude',
    '--focus',
    '--json',
    '--',
    'codex',
    '-m',
    'o3',
  ]);

  assert.equal(rich.like, 'rex:abcd1234');
  assert.equal(rich.waitAgent, 'claude');
  assert.equal(rich.focus, true);
  assert.equal(rich.json, true);
  assert.deepEqual(rich.argv, ['codex', '-m', 'o3']);

  assert.equal(parseNew([folder, '--focus', '--no-focus']).focus, false);
  assert.equal(parseNew([folder, '--space=ops']).spaceExplicit, true);
  assert.throws(
    () => parseNew([folder, '--like', 't1', '--space', 'ops']),
    /--like and --space cannot be used together/
  );
  assert.throws(() => parseNew([]), /usage: herd new/);
  assert.throws(() => parseNew([join(folder, 'nope')]), /is not a folder/);
  assert.throws(() => parseNew([folder, '--bogus']), /unknown option --bogus/);
});

test('commandBin, promptArgs (incl. env K=V agy), and scrubEnvArgv', () => {
  assert.equal(commandBin(['claude']), 'claude');
  assert.equal(commandBin(['env', 'CLAUDE_CONFIG_DIR=/x', 'agy', '--model', 'm']), 'agy');
  assert.equal(commandBin(['env', '-u', 'FOO', 'BAR=1', '/usr/local/bin/codex']), 'codex');

  assert.deepEqual(promptArgs(['claude'], 'hi'), ['hi']);
  assert.deepEqual(promptArgs(['agy', '--model', 'x'], 'hi'), ['-i', 'hi']);
  assert.deepEqual(promptArgs(['env', 'K=V', 'agy'], 'hi'), ['-i', 'hi']);
  assert.deepEqual(promptArgs(['claude'], null), []);

  assert.deepEqual(scrubEnvArgv(['claude'], ['REX_BLOCK']), ['env', '-u', 'REX_BLOCK', 'claude']);
  assert.deepEqual(scrubEnvArgv(['env', '-u', 'A', 'X=1', 'claude'], ['A', 'B']), [
    'env',
    '-u',
    'B',
    '-u',
    'A',
    'X=1',
    'claude',
  ]);
});

test('herd new on Herdr opens a tab with Rex env scrubbed, --json schema, folder match, --like', (t) => {
  const env = replayHome(t);
  const folder = project(env);
  const argv = [folder, '--task', 'land:atlas fix it'];
  const tab = {
    space: 'sp1',
    folder,
    argv: [...SCRUB_REX, 'claude'],
    name: 'claude',
    focus: false,
    task: 'land:atlas fix it',
  };
  const calls = [
    guardCall(folder, argv),
    ...herdrWindow([{ id: 'sp1', name: 'atlas', tabs: [] }]),
    call('herdr-app', ['do', 'tab.new', JSON.stringify(tab)], { terminal: 't40' }),
  ];
  const out = runHerd(env, ['new', ...argv], { calls });

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(out.stdout, 'opened t40 in atlas / claude\n');

  // Matches space by folder even when space name differs, and returns exact --json shape.
  const folderArgv = [folder, '--focus', '--json'];
  const folderCalls = [
    guardCall(folder, folderArgv),
    ...herdrWindow([{ id: 'sp9', name: 'custom-label', folder, tabs: [] }]),
    call(
      'herdr-app',
      [
        'do',
        'tab.new',
        JSON.stringify({
          space: 'sp9',
          folder,
          argv: [...SCRUB_REX, 'claude'],
          name: 'claude',
          focus: true,
        }),
      ],
      { terminal: 't42' }
    ),
  ];
  const jsonOut = runHerd(env, ['new', ...folderArgv], { calls: folderCalls });

  assert.equal(jsonOut.status, 0, jsonOut.stdout + jsonOut.stderr);
  assert.deepEqual(JSON.parse(jsonOut.stdout), {
    backend: 'herdr',
    address: 't42',
    terminal: 't42',
    space: 'custom-label',
    tab: 'claude',
    session: null,
    window: null,
    createdSpace: false,
    agentState: null,
  });

  // --like picks the space hosting that terminal.
  const likeArgv = [folder, '--like', 't7'];
  const likeCalls = [
    guardCall(folder, likeArgv),
    ...herdrWindow([
      { id: 'sp-like', name: 'other', tabs: [{ id: 'tb1', terminals: [{ terminal: 't7' }] }] },
    ]),
    call(
      'herdr-app',
      [
        'do',
        'tab.new',
        JSON.stringify({
          space: 'sp-like',
          folder,
          argv: [...SCRUB_REX, 'claude'],
          name: 'claude',
          focus: false,
        }),
      ],
      { terminal: 't43' }
    ),
  ];
  const likeOut = runHerd(env, ['new', ...likeArgv], { calls: likeCalls });

  assert.equal(likeOut.stdout, 'opened t43 in other / claude\n');
});

test('herd new on Herdr makes the space when there is none', (t) => {
  const env = replayHome(t);
  const folder = project(env);
  const argv = [folder, '--task', 'go', '--', 'agy'];
  const space = {
    name: 'atlas',
    folder,
    tab: 'agy',
    argv: [...SCRUB_REX, 'agy', '-i', 'go'],
    focus: false,
  };
  const calls = [
    guardCall(folder, argv),
    ...herdrWindow([]),
    call('herdr-app', ['do', 'space.new', JSON.stringify(space)], { terminal: 't41' }),
  ];
  const out = runHerd(env, ['new', ...argv], { calls });

  assert.equal(out.stdout, 'opened t41 in new space atlas / agy\n');
});

test('herd new stops on the spawn guard and opens nothing', (t) => {
  const env = replayHome(t);
  const folder = project(env);
  const calls = [
    guardCall(
      folder,
      [folder],
      'BLOCK: No, not yet: a new Herdr tab needs a place to land first.\n'
    ),
  ];
  const out = runHerd(env, ['new', folder], { calls });

  assert.equal(out.status, 1);
  assert.match(out.stdout, /^No, not yet/);
  assert.deepEqual(
    out.calls.map((c) => c[0]),
    ['spawn-guard']
  );
});

test('herd new refuses two Herdr spaces with the same name', (t) => {
  const env = replayHome(t);
  const folder = project(env);
  const calls = [
    guardCall(folder, [folder]),
    ...herdrWindow([
      { id: 'a', name: 'atlas' },
      { id: 'b', name: 'atlas' },
    ]),
  ];
  const out = runHerd(env, ['new', folder], { calls });

  assert.equal(out.status, 2);
  assert.match(out.stdout, /2 Herdr spaces are named atlas; pass --space/);
});

test('herd new on Rex uses session.list only (no process scan), scrubs Herdr env, supports --json/--focus', (t) => {
  const env = replayHome(t);
  const folder = project(env);
  const argv = [folder, '--name', 'fix', '--task', 'go'];
  const S = 'session:5e551011-0000-4000-8000-000000000001';
  const calls = [
    guardCall(folder, argv),
    call('rex', [...R, 'api', 'call', 'session.list'], {
      sessions: [{ session_id: S, label: 'atlas' }],
    }),
    call('rex', [...R, 'api', 'call', '-s', S, 'session.view'], {
      session_id: S,
      label: 'atlas',
      windows: [
        {
          window_id: 'window:w',
          label: 'fix',
          layers: [
            {
              blocks: [
                {
                  block_id: 'block:feedbeef-0000-4000-8000-000000000001',
                  creator_name: 'com.superlogical.terminal',
                },
              ],
            },
          ],
        },
      ],
    }),
    call(
      'rex',
      [
        ...R,
        'window',
        'new',
        'fix',
        '-s',
        S,
        '-c',
        folder,
        '--focus=false',
        '--interactive',
        '--json',
        '--',
        ...SCRUB_HERDR,
        'claude',
        'go',
      ],
      { window_id: 'window:w', block_ids: ['block:feedbeef-0000-4000-8000-000000000001'] }
    ),
  ];
  const out = runHerd(env, ['--backend', 'rex', 'new', ...argv], { calls });

  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.equal(out.stdout, 'opened rex:feedbeef in rex session atlas / fix\n');
  assert.ok(!out.calls.some((c) => JSON.stringify(c).includes('block.method')));

  // UUIDv7 sibling collision (same 8-hex-char prefix within 65.5 s) returns disambiguated prefix.
  const bOld = 'block:abcde123-36df-7000-8000-000000000001';
  const bNew = 'block:abcde123-371e-7000-8000-000000000002';
  const collideArgv = [folder, '--name', 'second', '--json'];
  const collideCalls = [
    guardCall(folder, collideArgv),
    call('rex', [...R, 'api', 'call', 'session.list'], {
      sessions: [{ session_id: S, label: 'atlas' }],
    }),
    call('rex', [...R, 'api', 'call', '-s', S, 'session.view'], {
      session_id: S,
      label: 'atlas',
      windows: [
        {
          window_id: 'window:w1',
          label: 'first',
          layers: [
            {
              blocks: [
                { block_id: bOld, creator_name: 'com.superlogical.terminal' },
                { block_id: bNew, creator_name: 'com.superlogical.terminal' },
              ],
            },
          ],
        },
      ],
    }),
    call(
      'rex',
      [
        ...R,
        'window',
        'new',
        'second',
        '-s',
        S,
        '-c',
        folder,
        '--focus=false',
        '--interactive',
        '--json',
        '--',
        ...SCRUB_HERDR,
        'claude',
      ],
      { window_id: 'window:w2', block_ids: [bNew] }
    ),
  ];
  const collided = runHerd(env, ['--backend', 'rex', 'new', ...collideArgv], {
    calls: collideCalls,
  });

  assert.equal(collided.status, 0, collided.stdout + collided.stderr);
  assert.equal(JSON.parse(collided.stdout).address, 'rex:abcde123-37');
  assert.equal(JSON.parse(collided.stdout).terminal, 'rex:abcde123-37');

  // Creating a brand-new Rex session with --json.
  const newArgv = [folder, '--name', 'fix', '--json'];
  const createCalls = [
    guardCall(folder, newArgv),
    call('rex', [...R, 'api', 'call', 'session.list'], { sessions: [] }),
    call(
      'rex',
      [
        ...R,
        'new',
        'atlas',
        '-c',
        folder,
        '--window',
        'fix',
        '--interactive',
        '--json',
        '--',
        ...SCRUB_HERDR,
        'claude',
      ],
      {
        session_id: 'session:new1',
        initial_windows: [
          { window_id: 'window:w1', block_ids: ['block:cafebabe-0000-4000-8000-000000000001'] },
        ],
      }
    ),
  ];
  const created = runHerd(env, ['--backend', 'rex', 'new', ...newArgv], { calls: createCalls });

  assert.equal(created.status, 0, created.stdout + created.stderr);
  assert.deepEqual(JSON.parse(created.stdout), {
    backend: 'rex',
    address: 'rex:cafebabe',
    terminal: 'rex:cafebabe',
    space: 'atlas',
    tab: 'fix',
    session: 'session:new1',
    window: 'window:w1',
    createdSpace: true,
    agentState: null,
  });

  // Wrong-backend --like refuses with exit 6 before calling spawn-guard.
  const wrongLike = runHerd(env, ['--backend', 'rex', 'new', folder, '--like', 't7'], {
    calls: [],
  });

  assert.equal(wrongLike.status, 6);
  assert.deepEqual(wrongLike.calls, []);
});

test('herd new --like on Rex places window in matched block session with --focus=true', (t) => {
  const env = replayHome(t);
  const folder = project(env);
  const S = 'session:5e551011-0000-4000-8000-000000000001';
  const B = 'block:11223344-0000-4000-8000-000000000001';
  const argv = [folder, '--like', 'rex:11223344', '--focus', '--json'];
  const calls = [
    guardCall(folder, argv),
    call('rex', [...R, 'api', 'call', 'session.list'], {
      sessions: [{ session_id: S, label: 'shared-space' }],
    }),
    call('rex', [...R, 'api', 'call', '-s', S, 'session.view'], {
      session_id: S,
      label: 'shared-space',
      windows: [
        {
          window_id: 'window:w0',
          label: 'lead',
          layers: [
            {
              blocks: [{ block_id: B, creator_name: 'com.superlogical.terminal' }],
            },
          ],
        },
      ],
    }),
    call(
      'rex',
      [
        ...R,
        'window',
        'new',
        'claude',
        '-s',
        S,
        '-c',
        folder,
        '--focus=true',
        '--interactive',
        '--json',
        '--',
        ...SCRUB_HERDR,
        'claude',
      ],
      { window_id: 'window:w2', block_ids: ['block:55667788-0000-4000-8000-000000000001'] }
    ),
  ];
  const out = runHerd(env, ['--backend', 'rex', 'new', ...argv], { calls });

  assert.equal(out.status, 0, out.stdout + out.stderr);

  const parsed = JSON.parse(out.stdout);

  assert.equal(parsed.space, 'shared-space');
  assert.equal(parsed.address, 'rex:55667788');
  assert.equal(parsed.createdSpace, false);
  assert.ok(!out.calls.some((c) => JSON.stringify(c).includes('block.method')));
});

test('new on rex refuses a folder whose name rex would read as an option', (t) => {
  const env = replayHome(t);
  const folder = project(env, '--server=127.0.0.1:1');
  const calls = [
    guardCall(folder, [folder]),
    call('rex', [...R, 'api', 'call', 'session.list'], { sessions: [] }),
  ];
  const out = runHerd(env, ['--backend', 'rex', 'new', folder], { calls });

  assert.equal(out.status, 2, out.stdout);
  assert.match(out.stdout, /refused: rex would read the name .* as an option.*--space/);
  assert.ok(!out.calls.some((c) => c.includes('-c')), 'rex new never ran');
});

test('waitForAgent and newOnRex --wait-agent succeed, or fail with last 15 screen lines', async () => {
  let polls = 0;
  const ok = await waitForAgent('rex:abcd1234', 'claude', {
    pollMs: 1,
    timeoutMs: 200,
    get: () => {
      polls++;

      return polls >= 2
        ? { state: 'live', status: { app: 'claude-code', state: 'idle' } }
        : { state: 'live', status: null };
    },
    screen: () => '',
  });

  assert.deepEqual(ok, { ok: true, agentState: 'idle', address: null });
  assert.equal(polls, 2);

  const twenty = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n');
  const exited = await waitForAgent('rex:abcd1234', 'claude', {
    pollMs: 1,
    timeoutMs: 200,
    get: () => ({ state: 'finished', status: null }),
    screen: () => twenty,
  });

  assert.equal(exited.ok, false);
  assert.match(exited.reason, /exited before claude started/);
  assert.equal(exited.tail.length, 15);
  assert.equal(exited.tail[0], 'line-6');
  assert.equal(exited.tail[14], 'line-20');

  const prevExit = process.exitCode;
  const timedOut = JSON.parse(
    await newOnRex(
      {
        folder: '/tmp',
        space: 'atlas',
        spaceExplicit: false,
        like: null,
        name: 'claude',
        task: null,
        waitAgent: 'claude',
        focus: false,
        json: true,
        argv: ['claude'],
      },
      {
        sessions: () => [],
        open: () => ({
          session: 'session:s1',
          window: 'window:w1',
          block: 'block:abcd1234-0000-4000-8000-000000000001',
          createdSpace: true,
        }),
        get: () => ({ state: 'live', status: null }),
        screen: () => 'booting...\nstill loading\n',
        pollMs: 1,
        timeoutMs: 5,
      }
    )
  );

  assert.equal(process.exitCode, 1);
  assert.equal(timedOut.error, 'wait_failed');
  assert.match(timedOut.reason, /timed out/);
  assert.deepEqual(timedOut.screenTail, ['booting...', 'still loading']);
  process.exitCode = prevExit;
});
