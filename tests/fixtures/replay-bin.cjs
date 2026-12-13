#!/usr/bin/env node
// Record/replay stand-in for the programs herd runs (hc, herdr-app, bosun, context-guard, rex).
// Linked under each program's name in a scratch bin dir placed first on PATH.
//
// Replay (default): answers from REPLAY_FIXTURE, a JSON file of
// `{ calls: [{ bin, args, stdout, stderr?, status? }] }`, matching the program name and its
// exact argv. A call with no recording fails loudly (exit 97), so a refactor that starts
// asking the environment something new shows up as a test failure, not a silent pass.
//
// Record: with REPLAY_RECORD=1 it runs the real program (found on REPLAY_REAL_PATH, the PATH
// without this dir) and appends what it printed to REPLAY_FIXTURE.
//
// Either way each call is appended to REPLAY_LOG as one JSON line `[bin, ...args]`.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const bin = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const { REPLAY_FIXTURE, REPLAY_LOG, REPLAY_RECORD, REPLAY_REAL_PATH } = process.env;

if (REPLAY_LOG) {
  fs.appendFileSync(REPLAY_LOG, JSON.stringify([bin, ...args]) + '\n');
}

function load() {
  try {
    return JSON.parse(fs.readFileSync(REPLAY_FIXTURE, 'utf8'));
  } catch {
    return { calls: [] };
  }
}

function realProgram() {
  for (const dir of (REPLAY_REAL_PATH ?? '').split(':').filter(Boolean)) {
    const file = path.join(dir, bin);

    if (fs.existsSync(file)) {
      return file;
    }
  }

  return null;
}

function record() {
  const real = realProgram();

  if (!real) {
    process.stderr.write(`replay: ${bin} not found on REPLAY_REAL_PATH\n`);
    process.exit(97);
  }

  const out = spawnSync(real, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const fixture = load();

  fixture.calls.push({
    bin,
    args,
    stdout: out.stdout ?? '',
    stderr: out.stderr ?? '',
    status: out.status ?? 1,
  });
  fs.writeFileSync(REPLAY_FIXTURE, JSON.stringify(fixture, null, 2) + '\n');
  process.stdout.write(out.stdout ?? '');
  process.stderr.write(out.stderr ?? '');
  process.exit(out.status ?? 1);
}

function replay() {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const hit = load().calls.find(
    (c) => c.bin === bin && same(c.args, args) && (!c.whenExists || fs.existsSync(c.whenExists))
  );

  if (!hit) {
    process.stderr.write(`replay: no recorded call for ${bin} ${JSON.stringify(args)}\n`);
    process.exit(97);
  }

  // Recorded side effects, such as a transcript turn or paste-state marker file.
  if (hit.append) {
    fs.appendFileSync(hit.append.file, hit.append.text);
  }

  if (hit.touch) {
    fs.writeFileSync(hit.touch, '');
  }

  process.stdout.write(hit.stdout ?? '');
  process.stderr.write(hit.stderr ?? '');
  process.exit(hit.status ?? 0);
}

if (REPLAY_RECORD === '1') {
  record();
} else {
  replay();
}
