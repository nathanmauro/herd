import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashOf } from '../src/outbox.mjs';
import { call, replayHome, runHerd } from './fixtures/replay-env.mjs';

function retry(t, { state = 'failed', expected } = {}) {
  const env = replayHome(t);
  const dir = join(env.home, '.local/state/herd');
  const row = {
    event: 'send',
    id: 's1',
    at: new Date().toISOString(),
    target: 't7',
    state,
    expected,
    refused: state === 'failed',
  };

  mkdirSync(join(dir, 'texts'), { recursive: true });
  writeFileSync(join(dir, 'sends.jsonl'), JSON.stringify(row) + '\n');
  writeFileSync(join(dir, 'texts/s1.txt'), 'try again');

  return (...args) => {
    const calls = ['t7', 't8'].flatMap((address) => [
      call('hc', ['get', address, '--json'], { address, state: 'live' }),
      call('hc', ['send', '--json', '--', address, 'try again'], {}),
    ]);

    return runHerd(env, ['resend', 's1', ...args], { calls }, { HERD_HELD_SPAWN: '0' });
  };
}

test('resend refuses a mistyped or repeated destination before touching any tab', (t) => {
  const resend = retry(t);

  for (const args of [
    ['--too', 't8'],
    ['t8'],
    ['--to', 't8', '--to=t7'],
    ['--to', ''],
    ['--to=-t'],
    ['--dry-run'],
  ]) {
    const result = resend(...args);

    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stdout, /usage: herd resend/);
    assert.deepEqual(result.calls, []);
  }
});

test('resend cannot send a second copy while the first still waits', (t) => {
  const resend = retry(t, { state: 'held' });
  const result = resend('--to', 't8', '--force');

  assert.equal(result.status, 1);
  assert.match(result.stdout, /still held.*sends --ack s1/);
  assert.deepEqual(result.calls, []);
});

function claimedMessage(t, age) {
  const env = replayHome(t);
  const dir = join(env.home, '.local/state/herd');
  const text = 'try again';
  const heldAt = new Date(Date.now() - 3600000).toISOString();
  const at = new Date(Date.now() - age).toISOString();
  const log = [
    { event: 'send', id: 's1', target: 't7', sha: hashOf(text), state: 'held', at: heldAt },
    { event: 'state', id: 's1', state: 'sent', claim: 'first', at, deliveredAt: at },
  ];

  mkdirSync(join(dir, 'texts'), { recursive: true });
  writeFileSync(join(dir, 'sends.jsonl'), log.map((row) => JSON.stringify(row)).join('\n') + '\n');
  writeFileSync(join(dir, 'texts/s1.txt'), text);

  const calls = ['t7', 't8'].flatMap((address) => [
    call('hc', ['get', address, '--json'], { address, state: 'live' }),
    call('hc', ['send', '--json', '--', address, text], {}),
  ]);

  return (argv) => runHerd(env, argv, { calls }, { HERD_HELD_SPAWN: '0' });
}

for (const argv of [
  ['send', 't7', 'try again'],
  ['resend', 's1', '--to', 't8', '--force'],
]) {
  test(`${argv[0]} respects a fresh claim and allows a retry after two minutes`, (t) => {
    const active = claimedMessage(t, 90000)(argv);

    assert.equal(active.calls.filter(([, op]) => op === 'send').length, 0);
    assert.match(active.stdout, /being delivered.*s1|s1.*being delivered/);
    assert.equal(active.status, argv[0] === 'resend' ? 1 : 0);

    const expired = claimedMessage(t, 125000)(argv);

    assert.equal(expired.status, 0, expired.stdout);
    assert.equal(expired.calls.filter(([, op]) => op === 'send').length, 1);
  });
}

test('resend warns only when --to drops a saved session check', (t) => {
  const resend = retry(t, { expected: 'first-session' });
  const same = resend();

  assert.match(same.stdout, /refused/);
  assert.equal(same.stderr, '');
  const moved = resend('--to=t8');

  assert.match(moved.stderr, /--to.*t8.*without.*--expect-session first-session/);
  assert.equal(moved.calls.filter(([, op]) => op === 'send').length, 1);
  assert.equal(retry(t)('--to', 't8').stderr, '');
});
