import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { call, replayHome, runHerd } from './fixtures/replay-env.mjs';

const herd = fileURLToPath(new URL('../src/herd.mjs', import.meta.url));

// The protect hook, set the way a user sets it: in ~/.config/herd/hooks.json.
function protectWith(home, bin) {
  const config = join(home, '.config/herd');

  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, 'hooks.json'),
    JSON.stringify({ protect: [join(bin, 'protect-hook')] })
  );
}

function closeFixture(t, phase) {
  const home = mkdtempSync(join(tmpdir(), 'herd-close-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, '.local/bin');

  mkdirSync(bin, { recursive: true });
  const script = (name, source) =>
    writeFileSync(join(bin, name), '#!/bin/sh\n' + source, { mode: 0o755 });

  script('protect-hook', `echo '{"phase":"${phase}"}'`);
  protectWith(home, bin);
  const terminals = [
    { address: 't7', agent: 'claude-code' },
    { address: 't9', agent: 'hc' },
  ];

  script('hc', `echo '${JSON.stringify({ terminals })}'`);
  const tab = {
    id: 'tab7',
    terminals: terminals.map(({ address }) => ({
      terminal: address,
      pane: 'pane-' + address,
      status: 'idle',
    })),
  };
  const window = JSON.stringify({ spaces: [{ name: 'scratch', tabs: [tab] }] });

  script(
    'herdr-app',
    `if [ "$1" = ls ]; then echo '${window}'; else echo "$*" >> "$HOME/acts"; echo '{}'; fi`
  );
  const result = spawnSync(herd, ['close', 't7'], {
    env: { HOME: home, PATH: bin + ':' + process.env.PATH, HC_TERMINAL_ID: 't99' },
    encoding: 'utf8',
  });
  const acts = join(home, 'acts');

  return { result, acts: existsSync(acts) ? readFileSync(acts, 'utf8') : '' };
}

test('close preserves an unnamed view sharing the named terminal’s tab', (t) => {
  const { result, acts } = closeFixture(t, 'off');

  assert.equal(result.status, 0);
  assert.match(acts, /^do pane\.close .*pane-t7/);
});

test('close stops when the protect hook cannot say what is in use', (t) => {
  const { result, acts } = closeFixture(t, 'unknown');

  assert.equal(acts, '');
  assert.match(result.stdout, /refused: cannot tell which sessions are in use/);
  assert.notEqual(result.status, 0);
});

test('close on Herdr succeeds when the in-use session is a Rex pane and accepts hc: prefix', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'herd-close-rex-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const bin = join(home, '.local/bin');

  mkdirSync(bin, { recursive: true });
  const script = (name, source) =>
    writeFileSync(join(bin, name), '#!/bin/sh\n' + source, { mode: 0o755 });

  protectWith(home, bin);
  script(
    'protect-hook',
    `echo '{"phase":"on","session":{"pane_id":"rex:block:0123abcd-0000-4000-8000-000000000001","session_id":"s-rex"}}'`
  );
  script('hc', `echo '{"terminals":[{"address":"t7","agent":"claude-code"}]}'`);
  const win = JSON.stringify({
    spaces: [
      {
        name: 'scratch',
        tabs: [{ id: 'tab7', terminals: [{ terminal: 't7', pane: 'pane-t7', status: 'idle' }] }],
      },
    ],
  });

  script(
    'herdr-app',
    `if [ "$1" = ls ]; then echo '${win}'; else echo "$*" >> "$HOME/acts"; echo '{}'; fi`
  );

  const result = spawnSync(herd, ['close', 'hc:t7'], {
    env: { HOME: home, PATH: bin + ':' + process.env.PATH, HC_TERMINAL_ID: 't99' },
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(readFileSync(join(home, 'acts'), 'utf8'), /^do tab\.close .*tab7/);
});

test('a refused Herdr close returns failure and leaves other tabs alone', (t) => {
  const env = replayHome(t);
  const calls = [
    call('protect-hook', [], { phase: 'off' }),
    call('hc', ['ls', '--json'], { terminals: [] }),
    call('herdr-app', ['ls'], { spaces: [] }),
  ];
  const result = runHerd(env, ['close', 't99'], { calls });

  assert.match(result.stdout, /refused t99/);
  assert.equal(result.status, 1);
  assert.ok(!result.calls.some(([, command]) => command === 'do'));
});
