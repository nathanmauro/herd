import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { replayHome } from './fixtures/replay-env.mjs';

test('record mode runs the real program and keeps its answer for replay', (t) => {
  const env = replayHome(t);
  const real = join(env.home, 'real');
  const fixture = join(env.home, 'fixture.json');

  mkdirSync(real);
  writeFileSync(join(real, 'hc'), '#!/bin/sh\necho "real $*"\n', { mode: 0o755 });

  const base = { ...process.env, REPLAY_FIXTURE: fixture, REPLAY_REAL_PATH: real };
  const recorded = spawnSync(join(env.bin, 'hc'), ['ls', '--json'], {
    encoding: 'utf8',
    env: { ...base, REPLAY_RECORD: '1' },
  });

  assert.equal(recorded.stdout, 'real ls --json\n');
  assert.deepEqual(JSON.parse(readFileSync(fixture, 'utf8')).calls[0].args, ['ls', '--json']);

  const replayed = spawnSync(join(env.bin, 'hc'), ['ls', '--json'], {
    encoding: 'utf8',
    env: base,
  });

  assert.equal(replayed.stdout, 'real ls --json\n');
});

test('replay fails loudly on a call nobody recorded', (t) => {
  const env = replayHome(t);
  const fixture = join(env.home, 'fixture.json');

  writeFileSync(fixture, JSON.stringify({ calls: [] }));

  const out = spawnSync(join(env.bin, 'herdr-app'), ['do', 'tab.close', '{}'], {
    encoding: 'utf8',
    env: { ...process.env, REPLAY_FIXTURE: fixture },
  });

  assert.equal(out.status, 97);
  assert.match(out.stderr, /no recorded call for herdr-app/);
});
