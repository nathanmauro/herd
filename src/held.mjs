// Held sends: a `herd send` that hc refused because the target showed a dialog (an
// AskUserQuestion picker, a permission prompt). Typing would answer the dialog, so the send
// waits in the outbox as `held`, and one drainer process types it once the dialog closes.
//
// The drainer polls `hc get` for each held target and calls `deliver` only when the target is
// not blocked. hc's own refusal (no --force, ever) still guards the race where a new dialog opens
// between the look and the send: the send just stays held. It exits when nothing is held.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { matchesTerminal } from './backends/herdr.mjs';
import { claimHeld, mark as markSend, sends, stateDir, textOfSend } from './outbox.mjs';
import {
  agentAbsent,
  bookmark,
  composerAgentTarget,
  deliver,
  localSession,
  refusedText,
} from './send.mjs';
import { probeHerdr } from './sends.mjs';

const POLL_MS = Number(process.env.HERD_HELD_POLL_MS ?? 2000);

// A dialog nobody answers for a day: the words are stale, so tell whoever reads the outbox.
const HELD_MAX_MS = Number(process.env.HERD_HELD_MAX_MS ?? 24 * 60 * 60 * 1000);

const HERD = fileURLToPath(new URL('./herd.mjs', import.meta.url));
const lockPath = () => join(stateDir(), 'held-drainer.pid');

export const heldSends = (all = sends()) => all.filter((s) => s.state === 'held');

function alive(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function lockHolder() {
  try {
    const pid = Number(readFileSync(lockPath(), 'utf8').trim());

    return pid && alive(pid) ? pid : null;
  } catch {
    return null;
  }
}

// One drainer at a time, or a released send could be typed twice. A stale lock (its process
// died) is taken over; the read-back settles two processes that took it over at once.
function takeLock() {
  if (lockHolder()) {
    return false;
  }

  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(lockPath(), String(process.pid), { mode: 0o600 });

  return lockHolder() === process.pid;
}

function dropLock() {
  if (lockHolder() === process.pid) {
    rmSync(lockPath(), { force: true });
  }
}

// Starts the drainer in the background unless one runs. Detached and short-lived: it exits when
// the last held send is delivered or expires. HERD_HELD_SPAWN=0 keeps tests in charge of it.
export function ensureDrainer() {
  if (process.env.HERD_HELD_SPAWN === '0' || lockHolder()) {
    return;
  }

  try {
    const child = spawn(process.execPath, [HERD, 'sends', '--deliver-held'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, HERD_NO_VERIFY: '1' },
    });

    child.unref();
  } catch {
    // The next herd command's ambient check starts it again.
  }
}

// hc stamps the envelope (<hc from="t3mw">) with the calling pane, so each held send is typed
// as its sender, not as whichever pane happened to start the drainer.
function runAs(run, terminal) {
  const env = { ...process.env };

  if (terminal) {
    env.HC_TERMINAL_ID = terminal;
  } else {
    delete env.HC_TERMINAL_ID;
  }

  return (file, args, timeout, options = {}) => run(file, args, timeout, { ...options, env });
}

// What an expired send was still waiting for, from one last look.
function stuckOn({ target, expected }, run) {
  const probed = probeHerdr(target, run);

  if (!probed) {
    return `hc could not read ${target}`;
  }

  if (probed.gone) {
    return `${target} is gone`;
  }

  if (probed.detail.status?.state === 'blocked') {
    return `${target} never closed its dialog`;
  }

  if (expected && !readableSession(target, probed.detail)) {
    return `herd could not read which session ${target} holds, to check it is ${expected}`;
  }

  return `${target} was never ready for it`;
}

function readableSession(address, detail) {
  try {
    return localSession(address, detail)?.id ?? null;
  } catch {
    return null;
  }
}

// One look at one held send: deliver it, leave it, or settle it. Returns what happened.
async function release(held, run, now) {
  const address = held.target;

  if (now - Date.parse(held.at) > HELD_MAX_MS) {
    const hours = Math.round(HELD_MAX_MS / 3600000);
    const why = `held ${hours} h and ${stuckOn(held, run)}; nothing was typed`;

    markSend(held.id, 'failed', why, { refused: true });

    return 'expired';
  }

  const probed = probeHerdr(address, run);

  // An hc hiccup is not an answer: look again next pass.
  if (!probed) {
    return 'waiting';
  }

  if (probed.gone) {
    markSend(held.id, 'failed', `${address} is gone; nothing was typed`, { refused: true });

    return 'gone';
  }

  const { detail } = probed;

  if (!matchesTerminal(address, detail)) {
    markSend(held.id, 'failed', `cannot verify ${address}; nothing was typed`, { refused: true });

    return 'refused';
  }

  if (detail.status?.state === 'blocked') {
    return 'waiting';
  }

  const absent = agentAbsent(address, detail, run);

  if (absent) {
    markSend(held.id, 'failed', refusedText(address, absent), { refused: true });

    return 'absent';
  }

  // A composer addressed to a teammate would take the paste into that worker's queue.
  try {
    if (composerAgentTarget(address, run)) {
      return 'waiting';
    }
  } catch {
    // An unreadable screen proves nothing; hc still refuses a dialog.
  }

  let text;

  try {
    text = textOfSend(held.id);
  } catch {
    markSend(held.id, 'failed', 'its text file is missing', { refused: true });

    return 'missing';
  }

  let session = null;
  let mark = null;

  try {
    session = localSession(address, detail);
    mark = bookmark(session);
  } catch {
    // A transport-only delivery, as for a fresh send, unless the sender named a session.
  }

  // The check `send` made was hours ago, maybe: the terminal can hold another conversation now.
  // One that can't be read proves neither, so the send waits.
  if (held.expected && !session?.id) {
    return 'waiting';
  }

  if (held.expected && session.id !== held.expected) {
    const why = `${address} now holds session ${session.id}, not ${held.expected}`;

    markSend(held.id, 'failed', `${why}; nothing was typed`, { refused: true });

    return 'changed';
  }

  const fields = {
    program: session?.program ?? held.program,
    busy: detail.status?.state === 'working',
  };
  const extra = {
    deliveredAt: new Date().toISOString(),
    session: session?.id ?? held.session ?? null,
    transcript: mark?.path ?? null,
    offset: mark?.offset ?? 0,
    ino: mark?.file?.ino ?? null,
    busy: fields.busy,
  };
  const options = { address, text, fields, session, mark, force: false, extra };

  // The looks above take a while; `herd sends --ack` may have cancelled it meanwhile.
  if (!claimHeld(held.id, extra)) {
    return 'cancelled';
  }

  const result = await deliver(held.id, { ...options, run: runAs(run, held.from?.terminal) });

  if (result.cancelled) {
    return 'cancelled';
  }

  return result.held ? 'waiting' : 'delivered';
}

// One pass over every held send, oldest first, at most one per target: the next one waits for
// the target to take the first. Re-reads the outbox per send, so a twin drainer cannot repeat it.
export async function drainOnce(run, now = Date.now()) {
  const done = new Set();
  const results = [];

  for (const held of heldSends()) {
    if (done.has(held.target)) {
      continue;
    }

    const still = heldSends().find((s) => s.id === held.id);

    if (!still) {
      continue;
    }

    const outcome = await release(still, run, now);

    results.push({ id: held.id, target: held.target, outcome });

    if (outcome === 'delivered' || outcome === 'waiting') {
      done.add(held.target);
    }
  }

  return results;
}

// `herd sends --deliver-held [--once]`: the drainer loop, or a single pass (tests, by hand).
export async function drainCommand(argv, run) {
  if (!takeLock()) {
    return `a drainer already runs (pid ${lockHolder()})`;
  }

  try {
    if (argv.includes('--once')) {
      const results = await drainOnce(run);

      return results.length
        ? results.map((r) => `${r.id}  ${r.outcome}  ${r.target}`).join('\n')
        : 'nothing held';
    }

    while (heldSends().length) {
      await drainOnce(run);
      await delay(POLL_MS);
    }
  } finally {
    dropLock();
  }

  return 'nothing held';
}
