import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  EXIT,
  addressBackend,
  addressesOf,
  checkAddresses,
  selectBackend,
  stripHcPrefix,
} from '../src/backend.mjs';
import { replayHome, runHerd } from './fixtures/replay-env.mjs';

function configFile(t, text) {
  const dir = mkdtempSync(join(tmpdir(), 'herd-backend-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, 'backend');

  if (text !== null) {
    writeFileSync(file, text);
  }

  return file;
}

test('no flag and no config file is herdr, argv untouched', (t) => {
  const config = configFile(t, null);

  assert.deepEqual(selectBackend(['ls', '--json'], { config }), {
    name: 'herdr',
    how: 'default',
    argv: ['ls', '--json'],
  });
});

test('the config file picks the backend; --backend beats it', (t) => {
  const config = configFile(t, 'rex\n');

  assert.equal(selectBackend(['ls'], { config }).name, 'rex');
  assert.equal(selectBackend(['--backend', 't3', 'ls'], { config }).name, 't3');
  assert.equal(selectBackend(['ls', '--backend=herdr'], { config }).name, 'herdr');
});

test('--backend counts anywhere in an ordinary command', (t) => {
  const config = configFile(t, null);
  const picked = selectBackend(['restore', '--apply', '--backend', 'rex', 'build'], { config });

  assert.equal(picked.name, 'rex');
  assert.deepEqual(picked.argv, ['restore', '--apply', 'build']);
});

test("a send's message keeps a --backend it mentions", (t) => {
  const config = configFile(t, null);
  const argv = ['send', 't7', 'try', '--backend', 'rex', 'next'];
  const picked = selectBackend(argv, { config });

  assert.equal(picked.name, 'herdr');
  assert.deepEqual(picked.argv, argv);
  assert.equal(selectBackend(['--backend', 'rex', 'send', 'rex:ab', 'hi'], { config }).name, 'rex');
  assert.equal(
    selectBackend(['send', '--backend', 'rex', 'rex:ab', 'hi'], { config }).name,
    'herdr'
  );
  assert.throws(() => selectBackend(['--backend', 'rex', 'ls', '--backend', 't3'], { config }), {
    message: /given twice/,
  });
});

test('an unknown backend name refuses, from the flag or the file', (t) => {
  assert.throws(() => selectBackend(['--backend', 'tmux', 'ls'], { config: configFile(t, null) }), {
    message: /"tmux", not a backend/,
  });
  assert.throws(() => selectBackend(['ls'], { config: configFile(t, 'zellij') }), {
    message: /names "zellij"/,
  });
  assert.throws(() => selectBackend(['ls', '--backend'], { config: configFile(t, null) }), {
    message: /needs a name/,
  });
});

test('addresses carry their backend and never re-route', () => {
  assert.equal(addressBackend('t7'), 'herdr');
  assert.equal(addressBackend('machine/t7'), 'herdr');
  assert.equal(addressBackend('rex:0123abcd'), 'rex');
  assert.equal(addressBackend('t3:abcd1234'), 't3');

  assert.doesNotThrow(() => checkAddresses('focus', ['t7'], 'herdr'));
  assert.throws(
    () => checkAddresses('focus', ['rex:0123abcd'], 'herdr'),
    (e) => {
      assert.equal(e.code, EXIT.wrongBackend);
      assert.match(e.message, /rex address and herd is on herdr; nothing was done/);

      return true;
    }
  );
  assert.throws(
    () => checkAddresses('close', ['rex:0123abcd', 't7'], 'rex'),
    /t7 is a herdr address/
  );
  assert.equal(addressBackend('rex:--------'), null);
  assert.equal(addressBackend('rex:0123-567'), null);
  assert.equal(addressBackend('rex:block:--------'), null);
  assert.equal(addressBackend('rex:a'), null);
  assert.throws(
    () => checkAddresses('get', ['rex:--------'], 'rex'),
    (e) => {
      assert.equal(e.code, 2);
      assert.match(e.message, /not a valid rex address/);

      return true;
    }
  );
});

test('the addresses a command names: the first for one-target commands, all for close and away', () => {
  assert.deepEqual(addressesOf('send', ['--lead', 't7', 'rex:in', 'text']), ['t7']);
  assert.deepEqual(addressesOf('close', ['t7', 't8', '--dry']), ['t7', 't8']);
  assert.deepEqual(addressesOf('tidy', ['--apply', '--stale-days', '5', 't9']), ['t9']);
  assert.deepEqual(addressesOf('search', ['rex:', 'words']), []);
});

// ---- herd backend ----

test('herd backend names the active backend, how it was chosen, and its table', (t) => {
  const env = replayHome(t);
  const plain = runHerd(env, ['backend'], { calls: [] });

  assert.equal(plain.status, 0);
  assert.match(
    plain.stdout,
    /^backend: herdr \(default; no --backend and no .*\.config\/herd\/backend\)/
  );
  assert.match(plain.stdout, /\n  away +yes\n/);

  mkdirSync(join(env.home, '.config/herd'), { recursive: true });
  writeFileSync(join(env.home, '.config/herd/backend'), 'rex\n');

  const saved = runHerd(env, ['backend'], { calls: [] });

  assert.match(saved.stdout, /^backend: rex \(from .*\.config\/herd\/backend\)/);
  assert.match(saved.stdout, /\n  away +no: Rex has no hide-but-keep-running/);
  assert.deepEqual(saved.calls, [], 'herd backend asks no environment anything');

  const flag = runHerd(env, ['backend', '--backend', 't3'], { calls: [] });

  assert.match(flag.stdout, /^backend: t3 \(from --backend\)/);
});

test('hc: and case-insensitive rex:/rex:block: addresses route cleanly', () => {
  assert.equal(addressBackend('hc:t7'), 'herdr');
  assert.equal(addressBackend('HC:t7'), 'herdr');
  assert.equal(stripHcPrefix('hc:t7'), 't7');
  assert.equal(stripHcPrefix('t7'), 't7');
  assert.equal(addressBackend('REX:AABBCCDD'), 'rex');
  assert.equal(addressBackend('rex:block:0123abcd-0000-4000-8000-000000000001'), 'rex');
  assert.equal(addressBackend('REX:BLOCK:0123ABCD-0000-4000-8000-000000000001'), 'rex');

  assert.doesNotThrow(() => checkAddresses('get', ['hc:t7'], 'herdr'));
  assert.throws(() => checkAddresses('get', ['hc:t7'], 'rex'), { code: EXIT.wrongBackend });
  assert.throws(
    () => checkAddresses('get', ['rex:block:0123abcd-0000-4000-8000-000000000001'], 'herdr'),
    { code: EXIT.wrongBackend }
  );
});

test('addressesOf covers get, keys, type, read --lines, resend --to, and new --like', () => {
  assert.deepEqual(addressesOf('get', ['t7', '--json']), ['t7']);
  assert.deepEqual(addressesOf('keys', ['rex:0123abcd', 'esc', 'enter']), ['rex:0123abcd']);
  assert.deepEqual(addressesOf('type', ['--paste', 't7', 'rex:0123abcd']), ['t7']);
  assert.deepEqual(addressesOf('read', ['--lines', '10', 'rex:0123abcd']), ['rex:0123abcd']);
  assert.deepEqual(addressesOf('resend', ['s123', '--to', 'rex:0123abcd']), ['rex:0123abcd']);
  assert.deepEqual(addressesOf('resend', ['--to=hc:t7', 's123']), ['hc:t7']);
  assert.deepEqual(addressesOf('resend', ['s123']), []);
  assert.deepEqual(addressesOf('new', ['/tmp', '--like', 'rex:0123abcd']), ['rex:0123abcd']);
  assert.deepEqual(addressesOf('new', ['/tmp', '--', 'claude', '--like', 'rex:0123abcd']), []);
});

test('type keeps --backend inside text, new shields args after --, and --backend= works before send', (t) => {
  const config = configFile(t, null);
  const typed = selectBackend(['type', 't7', 'echo', '--backend', 'rex'], { config });

  assert.equal(typed.name, 'herdr');
  assert.deepEqual(typed.argv, ['type', 't7', 'echo', '--backend', 'rex']);

  const spawned = selectBackend(['new', '/tmp', '--', 'claude', '--backend', 'rex'], { config });

  assert.equal(spawned.name, 'herdr');
  assert.deepEqual(spawned.argv, ['new', '/tmp', '--', 'claude', '--backend', 'rex']);

  const eq = selectBackend(['--backend=rex', 'send', 'rex:0123abcd', 'try', '--backend', 't3'], {
    config,
  });

  assert.equal(eq.name, 'rex');
  assert.deepEqual(eq.argv, ['send', 'rex:0123abcd', 'try', '--backend', 't3']);

  const taskVal = selectBackend(['new', '/tmp', '--task', '--backend=rex'], { config });

  assert.equal(taskVal.name, 'herdr');
  assert.deepEqual(taskVal.argv, ['new', '/tmp', '--task', '--backend=rex']);
});

test('a session id never masks a cross-backend send target', (t) => {
  const args = ['--expect-session', 'example-id', 'rex:ab123456', '--', 'hello'];

  assert.deepEqual(addressesOf('send', args), ['rex:ab123456']);
  const result = runHerd(replayHome(t), ['--backend', 'herdr', 'send', ...args], { calls: [] });

  assert.equal(result.status, EXIT.wrongBackend);
  assert.deepEqual(result.calls, []);
});

test('a missing Herdr tool gives a first step instead of a spawn error', (t) => {
  const env = replayHome(t);
  const args = ['--backend', 'herdr', 'ls', '--fresh'];
  const path = join(env.home, 'empty');
  const missing = runHerd(env, args, { calls: [] }, { PATH: path });

  assert.equal(missing.status, 5);
  assert.match(missing.stdout, /hc.*PATH/);
  assert.doesNotMatch(missing.stdout, /spawnSync|ENOENT/);

  mkdirSync(path);
  writeFileSync(join(path, 'hc'), '#!/bin/sh\necho \'{"terminals":[]}\'\n', { mode: 0o755 });
  const app = runHerd(env, args, { calls: [] }, { PATH: path });

  assert.equal(app.status, 5);
  assert.match(app.stdout, /herdr-app.*PATH/);
  assert.doesNotMatch(app.stdout, /spawnSync|ENOENT/);
});
