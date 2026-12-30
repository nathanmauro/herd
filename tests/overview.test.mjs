import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BackendDown, Refusal } from '../src/backend.mjs';
import { demo, formatOverview, overview } from '../src/overview.mjs';
import { replayHome, runHerd } from './fixtures/replay-env.mjs';

const rex = {
  address: 'rex:abcd1234',
  status: 'blocked',
  app: 'claude-code',
  space: 'Atlas',
  tab: 'New tile',
};
const herdr = {
  address: 't14',
  app: 'codex',
  status: 'working',
  space: 'Relay',
  tab: 'Timing',
};

test('demo is deterministic even when local configuration is broken', (t) => {
  const env = replayHome(t);
  const config = join(env.home, '.config/herd');

  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'backend'), 'invalid');

  const out = runHerd(env, ['demo', '--json'], { calls: [] });

  assert.equal(out.status, 0);
  assert.deepEqual(JSON.parse(out.stdout), demo());
  assert.deepEqual(out.calls, []);
  assert.equal(out.stderr, '');
});

test('overview requests fresh lists in order and keeps only display fields', async () => {
  const calls = [];
  const report = await overview(['--fresh', '--json'], (name, args) => {
    calls.push([name, ...args]);

    const row = name === 'rex' ? rex : herdr;

    return JSON.stringify([{ ...row, tab: 'A\nB\u001b[1m', path: 'secret', prompt: 'secret' }]);
  });

  assert.deepEqual(calls, [
    ['rex', '--json', '--fresh'],
    ['herdr', '--json', '--fresh'],
  ]);
  assert.deepEqual(report.sources[0].sessions, [
    { address: rex.address, status: rex.status, agent: rex.app, space: 'Atlas', title: 'A B [1m' },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
  assert.doesNotMatch(formatOverview(report), /\u001b/);
});

test('an unavailable backend is distinct from an empty list and hides raw errors', async () => {
  const report = await overview(['t3', 'rex'], (name) => {
    if (name === 't3') {
      throw new BackendDown('t3', 'secret path');
    }

    return '[]';
  });

  assert.deepEqual(report.sources, [
    { backend: 't3', error: 'backend unavailable' },
    { backend: 'rex', sessions: [] },
  ]);
  assert.match(formatOverview(report), /No sessions/);
});

test('narrow terminals preserve full thread addresses and shorten long titles', async () => {
  const threadId = 'import:claude:11111111-1111-4111-8111-111111111111';
  const report = await overview(['t3'], () =>
    JSON.stringify([{ threadId, projectTitle: 'Atlas', title: 'x'.repeat(88), status: 'running' }])
  );
  const output = formatOverview(report, false, 44);

  assert.ok(output.includes('t3:' + threadId));
  assert.match(output, /1 session\n/);
  assert.match(output, /…$/);
  assert.ok(!output.includes('x'.repeat(44)));
});

test('malformed responses cannot introduce an address from a different backend', async () => {
  for (const reply of ['{}', 'not json', '[{}]', '[{"address":"t2"}]', '[{"address":"rex:bad"}]']) {
    const report = await overview(['rex'], () => reply);

    assert.deepEqual(report.sources, [{ backend: 'rex', error: 'could not read sessions' }]);
  }
});

test('duplicate backends and unknown options fail before any reads', async () => {
  for (const args of [['rex', 'rex'], ['other'], ['--apply']]) {
    await assert.rejects(overview(args, assert.fail), (e) => e instanceof Refusal && e.code === 2);
  }
});

function cached(env, filename, row) {
  const dir = join(env.home, '.cache/herd');

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), JSON.stringify({ at: Date.now(), rows: [row] }));
}

test('the CLI can combine both native caches without starting a backend', (t) => {
  const env = replayHome(t);

  cached(env, 'rows.json', herdr);
  cached(env, 'rows-rex.json', rex);

  const out = runHerd(env, ['overview', '--json'], { calls: [] }, { HERD_ROWS_MS: '60000' });
  const sources = JSON.parse(out.stdout).sources;

  assert.equal(out.status, 0);
  assert.deepEqual(
    sources.map((entry) => entry.sessions[0].address),
    [rex.address, herdr.address]
  );
  assert.deepEqual(out.calls, []);
});

test('the CLI returns exit 5 and the healthy sessions when Rex is absent', (t) => {
  const env = replayHome(t);

  cached(env, 'rows.json', herdr);

  const out = runHerd(
    env,
    ['overview', '--json'],
    { calls: [] },
    {
      HERD_ROWS_MS: '60000',
      HERD_REX_BIN: join(env.home, 'missing'),
    }
  );
  const [missing, healthy] = JSON.parse(out.stdout).sources;

  assert.equal(out.status, 5);
  assert.equal(missing.error, 'backend unavailable');
  assert.equal(healthy.sessions[0].address, herdr.address);
  assert.deepEqual(out.calls, []);
});

test('management commands reject misspelled preview flags before touching an adapter', (t) => {
  const env = replayHome(t);
  const cases = [
    ['close', 't1', '--dry-run'],
    ['away', 't2', '--dryy'],
    ['tidy', '--apply', '--only=t1'],
    ['tidy', '--apply', '--stale-days', '3', '--stale-days', '4'],
    ['restore', '--from', '--apply'],
    ['snapshot', '--dry'],
  ];

  for (const args of cases) {
    const out = runHerd(env, args, { calls: [] });

    assert.equal(out.status, 2, args.join(' '));
    assert.deepEqual(out.calls, []);
  }
});

test('asking for help on a cleanup command never applies a plan', (t) => {
  const env = replayHome(t);
  const out = runHerd(env, ['tidy', '--apply', '--help'], { calls: [] });

  assert.equal(out.status, 0);
  assert.match(out.stdout, /herd tidy/);
  assert.deepEqual(out.calls, []);
});

test('a configured launch policy cannot be silently skipped', (t) => {
  const env = replayHome(t);
  const out = runHerd(
    env,
    ['new', env.home],
    { calls: [] },
    {
      HERD_SPAWN_GUARD: join(env.home, 'missing-guard'),
    }
  );

  assert.match(out.stdout, /guard failed/);
  assert.deepEqual(out.calls, []);
});

test('a send without an address or message cannot report success', (t) => {
  const env = replayHome(t);

  for (const [backend, address] of [
    ['rex', 'rex:abcde123'],
    ['herdr', 't1'],
  ]) {
    for (const options of [[], [address, '--', '']]) {
      const out = runHerd(env, ['--backend', backend, 'send', ...options], { calls: [] });

      assert.equal(out.status, 2, out.stdout);
      assert.match(out.stdout, /usage: herd send/);
      assert.deepEqual(out.calls, []);
    }
  }
});

test('help names the live tools before the first command', (t) => {
  const env = replayHome(t);
  const out = runHerd(env, ['--help'], { calls: [] });

  assert.match(out.stdout, /macOS/);
  assert.match(out.stdout, /hc.*herdr-app/);
  assert.match(out.stdout, /T3 Code.*t3/);
  assert.deepEqual(out.calls, []);
});
