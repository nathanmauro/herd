// A scratch HOME and PATH where every program herd runs is the replay stand-in, and a helper
// that runs herd.mjs there and returns what it printed and every call it made.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERD = fileURLToPath(new URL('../../src/herd.mjs', import.meta.url));
const BIN = fileURLToPath(new URL('./replay-bin.cjs', import.meta.url));

export const PROGRAMS = ['hc', 'herdr-app', 'context-guard', 'rex', 't3', 'cockpit-spawn-guard'];

/** A scratch home with the stand-in linked under each program name; removed after the test. */
export function replayHome(t, { bosun = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'herd-replay-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const bin = join(home, 'fakebin');

  mkdirSync(bin, { recursive: true });

  const shim = join(bin, 'replay-bin.cjs');

  copyFileSync(BIN, shim);
  chmodSync(shim, 0o755);

  for (const name of PROGRAMS) {
    symlinkSync(shim, join(bin, name));
  }

  // herd looks for Bosun at ~/.local/bin/bosun.
  if (bosun) {
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    symlinkSync(shim, join(home, '.local/bin/bosun'));
  }

  return { home, bin };
}

/** Runs `herd <argv>` against `fixture` ({ calls }) and returns { status, stdout, calls }. */
export function runHerd(env, argv, fixture, extra = {}) {
  const fixtureFile = join(env.home, 'fixture.json');
  const log = join(env.home, 'calls.jsonl');

  writeFileSync(fixtureFile, JSON.stringify(fixture));
  rmSync(log, { force: true });

  const result = spawnSync(process.execPath, [HERD, ...argv], {
    encoding: 'utf8',
    env: {
      PATH: `${env.bin}:${process.env.PATH}`,
      HOME: env.home,
      HERD_NO_VERIFY: '1',
      HERD_ROWS_MS: '0',
      HERD_RESTORE_VERIFY_MS: '0',
      HERD_GUARD_CLI: join(env.bin, 'context-guard'),
      REPLAY_FIXTURE: fixtureFile,
      REPLAY_LOG: log,
      TZ: 'UTC',
      ...extra,
    },
  });

  const calls = existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

/** One recorded answer. */
export const call = (bin, args, stdout, status = 0) => ({
  bin,
  args,
  stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
  status,
});
