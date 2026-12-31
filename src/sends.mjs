// `herd sends` and `herd resend`: the outbox read back, and an explicit second try.
import { closeSync, mkdirSync, openSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { sessionOf, transcriptOf } from './transcripts/transcript.mjs';
import { EXIT, addressBackend } from './backend.mjs';
import * as rexMod from './backends/rex.mjs';
import { liveClaudeSessions } from './liveness.mjs';
import { oneLine } from './print.mjs';
import {
  PENDING,
  ack,
  isDelivering,
  mark as markSend,
  sends,
  stateDir,
  textOfSend,
  verifyPending,
} from './outbox.mjs';
import { backfill } from './backfill.mjs';
import { drainCommand, ensureDrainer, heldSends } from './held.mjs';
import { rexSend } from './send-rex.mjs';
import { send } from './send.mjs';

const SHELLS = /^-?(zsh|bash|sh|fish|dash|nu|tcsh|ksh|login)$/;

// The verifier on an ordinary herd call runs at most this often: `herd ls` is polled by several
// dashboards every few seconds, and each due send costs an hc call.
const AMBIENT_MS = 20 * 1000;
const WINDOW_MS = 48 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RECHECK_DAYS = 30;

const herdCmd = (backend) =>
  backend && backend !== 'herdr' ? `herd --backend ${backend}` : 'herd';

function isHcNotFound(error) {
  const text = String(error?.stderr ?? '').trim();

  if (!text) {
    return false;
  }

  try {
    return JSON.parse(text)?.error?.kind === 'not_found';
  } catch {
    return false;
  }
}

/**
 * Tri-state Herdr terminal probe via `hc get <address> --json`:
 *   `{ ok: true, detail }`  live terminal
 *   `{ gone: true }`        terminal affirmatively not found (`error.kind === 'not_found'`) or ended
 *   `null`                  hc unreachable, timed out, missing or unreadable (indeterminate)
 */
export function probeHerdr(address, run) {
  let raw;

  try {
    raw = run('hc', ['get', address, '--json'], 5000);
  } catch (e) {
    return isHcNotFound(e) ? { gone: true } : null;
  }

  let detail;

  try {
    detail = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
    return null;
  }

  if (detail.state && detail.state !== 'live') {
    return { gone: true };
  }

  return { ok: true, detail };
}

function classifyDetail(target, detail, readScreen) {
  const argv0 = String(detail.foreground?.argv?.[0] ?? '')
    .split('/')
    .pop();

  if (!SHELLS.test(argv0)) {
    let session = null;

    try {
      session = sessionOf(target, detail);
    } catch {
      // Unknown session: judged by time alone.
    }

    const transcript = session ? transcriptOf(session) : null;

    return { shell: false, session: session?.id ?? null, transcript };
  }

  let screen = '';

  try {
    screen = readScreen();
  } catch {
    // A shell in front is evidence enough.
  }

  return { shell: true, screen };
}

// Safe Rex probe: delegates to backends/rex.mjs's `rexProbe` when available, always returning null
// when Rex is unreachable, errors, times out, or returns a non-synchronous value.
function probeRexSend(target, rexProbe, rexIo) {
  if (typeof rexProbe !== 'function') {
    return null;
  }

  let res;

  try {
    res = rexProbe(target, rexIo);
  } catch {
    return null;
  }

  if (!res || typeof res.then === 'function') {
    return null;
  }

  if (res.gone) {
    return { gone: true };
  }

  if (!res.ok || !res.detail) {
    return null;
  }

  return classifyDetail(target, res.detail, () => {
    if (!res.session || !res.block || typeof rexIo?.capture !== 'function') {
      return '';
    }

    return rexIo.capture(res.session, res.block).split(/\r?\n/).slice(-20).join('\n');
  });
}

// The target pane now, for a send old enough to judge. Returns null whenever a backend is
// unreachable or unreadable so pending sends stay pending instead of turning falsely lost.
export function probeOf(run, { rexProbe = rexMod.rexProbe, rexIo = rexMod.REX_IO } = {}) {
  return (entry) => {
    const backend = entry.backend ?? 'herdr';

    if (backend === 'rex') {
      return probeRexSend(entry.target, rexProbe, rexIo);
    }

    if (backend !== 'herdr') {
      return null;
    }

    const probed = probeHerdr(entry.target, run);

    if (!probed) {
      return null;
    }

    if (probed.gone) {
      return { gone: true };
    }

    return classifyDetail(entry.target, probed.detail, () =>
      JSON.parse(run('hc', ['read', '--json', '--lines', '0', '--', entry.target], 2000))
        .text.split('\n')
        .slice(-20)
        .join('\n')
    );
  };
}

// Runs from main() after every command. Cheap when nothing is pending; never throws.
export function ambientVerify(run) {
  try {
    const stamp = join(stateDir(), 'verified.stamp');
    const last = statSync(stamp, { throwIfNoEntry: false });

    if (last && Date.now() - last.mtimeMs < AMBIENT_MS) {
      return;
    }

    const all = sends();

    // A held send whose drainer died (a reboot, a kill) gets a new one here.
    if (heldSends(all).length) {
      ensureDrainer();
    }

    if (!all.some((s) => PENDING.has(s.state))) {
      return;
    }

    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    closeSync(openSync(stamp, 'a', 0o600));
    utimesSync(stamp, new Date(), new Date());
    verifyPending({ probe: probeOf(run), all });
  } catch {
    // The outbox never breaks the command it rides on.
  }
}

function ago(at, now) {
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));

  if (s < 90) {
    return `${s}s`;
  }

  return s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
}

export function sendLine(s, now = Date.now()) {
  const who = [s.target, s.program].filter(Boolean).join(' ');
  const evidence = s.evidence?.length > 160 ? `${s.evidence.slice(0, 159)}…` : s.evidence;
  const why = evidence ? `  (${evidence})` : '';
  const tags = [s.backfill && 'backfill', s.via, s.resendOf && `resend of ${s.resendOf}`]
    .filter(Boolean)
    .join(', ');

  return (
    `${s.id}  ${s.state.padEnd(8)}  ${who} · ${ago(s.at, now)} ago` +
    `${tags ? ` · ${tags}` : ''}  "${s.preview}"${why}`
  );
}

// `--backfill [paths…] [--since <date>]`: rebuild sends from explicit sender transcripts since local midnight, verify each and print what never landed.
function backfillCommand(argv) {
  const at = argv.indexOf('--since');
  const midnight = new Date();

  midnight.setHours(0, 0, 0, 0);

  const since = at >= 0 ? Date.parse(argv[at + 1]) : midnight.getTime();
  const paths = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--since');

  if (!paths.length || !Number.isFinite(since)) {
    throw new Error('usage: herd sends --backfill <transcript or directory>… [--since <date>]');
  }

  const report = backfill(paths, since);
  const counts = {};

  for (const r of report) {
    counts[r.state] = (counts[r.state] ?? 0) + 1;
  }

  const missing = report.filter((r) => r.state !== 'accepted');
  const lines = missing.map(
    (r) =>
      `${r.id}  ${r.state.padEnd(8)}  ${r.target} · ${r.at}  "${r.text.replace(/\s+/g, ' ').slice(0, 90)}"  (${r.evidence})`
  );
  const summary = Object.entries(counts)
    .map(([state, count]) => `${count} ${state}`)
    .join(', ');

  return [
    `backfill: ${report.length} sends since ${new Date(since).toISOString()}: ${summary || 'none'}`,
    ...lines,
  ].join('\n');
}

export async function sendsCommand(argv, run) {
  if (argv.includes('--ack')) {
    const ids = argv.filter((a) => !a.startsWith('--'));
    const known = new Map(sends().map((s) => [s.id, s]));
    const missing = ids.filter((id) => !known.has(id));
    const found = ids.filter((id) => known.has(id));

    found.forEach((id) => ack(id));

    // Report what the ack actually stopped. A drainer may have claimed it since our first read.
    const after = new Map(sends().map((s) => [s.id, s]));
    const cancelled = found.filter((id) => after.get(id)?.cancelled);
    const typing = found.filter((id) => isDelivering(after.get(id)));

    // A drainer from 0.1.2 reads only state rows. Without this one it would still type the message.
    cancelled.forEach((id) =>
      markSend(id, 'failed', 'cancelled; nothing was typed', { refused: true })
    );

    const summary = missing.length ? `no such send: ${missing.join(' ')}` : `acked ${ids.length}`;

    return [
      summary,
      cancelled.length && `cancelled while held: ${cancelled.join(' ')}`,
      typing.length && `already being typed: ${typing.join(' ')}`,
    ]
      .filter(Boolean)
      .join('; ');
  }

  if (argv.includes('--deliver-held')) {
    return drainCommand(argv, run);
  }

  if (argv.includes('--backfill')) {
    return backfillCommand(argv.filter((a) => a !== '--backfill'));
  }

  const recheckAt = argv.indexOf('--recheck');
  const recheckDays = recheckAt >= 0 ? Number(argv[recheckAt + 1]) : 1;

  if (!(recheckDays > 0 && recheckDays <= MAX_RECHECK_DAYS)) {
    process.exitCode = 2;

    return `usage: herd sends [--unconfirmed] [--recheck <1-${MAX_RECHECK_DAYS} days>] [--all] [--json] [n]`;
  }

  const rest = recheckAt >= 0 ? argv.filter((_, i) => i !== recheckAt + 1) : argv;
  const json = rest.includes('--json');
  const problems = rest.includes('--unconfirmed');
  const all = rest.includes('--all');
  const n = Number(rest.find((a) => /^\d+$/.test(a)) ?? (problems ? 1000 : 20));
  const now = Date.now();

  // A failed or lost send from the last day is looked for again. `--recheck <days>` goes further
  // back, for sends an older herd misjudged; two weeks of transcripts take ~10 s to read.
  verifyPending({ probe: probeOf(run), recheck: true, recheckMs: recheckDays * DAY_MS });

  // A problem stays listed until acked; the window only trims the plain listing.
  const logged = sends();

  if (heldSends(logged).length) {
    ensureDrainer();
  }

  let rows = logged
    .filter((s) => all || problems || now - Date.parse(s.at) < WINDOW_MS)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let folded = [];

  if (problems) {
    const open = rows.filter((s) => s.state !== 'accepted' && !s.acked);

    ({ rows, folded } = foldResent(open, logged));

    // JSON keeps every problem, each settled one naming the send that delivered its text.
    if (json) {
      const settledBy = new Map(folded.flatMap((f) => f.ids.map((id) => [id, f.by])));

      rows = open.map((s) => (settledBy.has(s.id) ? { ...s, settledBy: settledBy.get(s.id) } : s));
    }
  }

  rows = rows.slice(-n);

  if (json) {
    return JSON.stringify(rows, null, 2);
  }

  const foldNote = folded.length ? [foldedLine(folded)] : [];

  if (!rows.length) {
    return [problems ? 'no unconfirmed sends' : 'no sends logged', ...foldNote].join('\n');
  }

  const counts = {};

  for (const s of rows) {
    counts[s.state] = (counts[s.state] ?? 0) + 1;
  }

  const summary = Object.entries(counts)
    .map(([state, count]) => `${count} ${state}`)
    .join(', ');

  return [...rows.map((s) => sendLine(s, now)), `-- ${summary}`, ...foldNote].join('\n');
}

// A problem is settled by a later accepted send of the same text to the same target that
// carries it on: a resend whose chain (resendOf) reaches the problem, or a send from the same
// target session. The same words to a reused pane days later are a new message, not a delivery.
// `folded`: [{ by, ids }] per accepted send, oldest problem first.
export function foldResent(problems, logged) {
  const byId = new Map(logged.map((s) => [s.id, s]));
  const accepted = logged.filter((s) => s.state === 'accepted' && s.sha);
  const byAccepted = new Map();
  const rows = [];

  for (const send of problems) {
    const at = Date.parse(send.at);
    const later = accepted.find(
      (s) =>
        s.sha === send.sha &&
        s.target === send.target &&
        Date.parse(s.at) > at &&
        carriesOn(s, send, byId)
    );

    if (!later) {
      rows.push(send);
      continue;
    }

    const ids = byAccepted.get(later.id) ?? [];

    ids.push(send.id);
    byAccepted.set(later.id, ids);
  }

  const folded = [...byAccepted].map(([by, ids]) => ({ by, ids }));

  return { rows, folded };
}

// Whether `later`, or a send its resend chain repeats, is `problem` or went to its session.
function carriesOn(later, problem, byId) {
  const seen = new Set();

  for (let at = later; at && !seen.has(at.id); at = byId.get(at.resendOf)) {
    seen.add(at.id);

    if (at.id === problem.id || (at.session && at.session === problem.session)) {
      return true;
    }
  }

  return false;
}

function foldedLine(folded) {
  const count = folded.reduce((n, f) => n + f.ids.length, 0);
  const groups = folded.map((f) => `${f.ids.join(' ')} -> ${f.by}`).join('; ');

  return `-- ${count} settled by a later accepted send of the same text: ${groups}`;
}

function parseResendArgs(argv) {
  const usage = { error: 'usage: herd resend <id> [--to <t>] [--lead] [--resume] [--force]' };
  let id = null;
  let to = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--to' || arg.startsWith('--to=')) {
      const value = arg === '--to' ? argv[++i] : arg.slice(5);

      if (to !== null || !value || value.startsWith('-') || /\s/.test(value)) {
        return usage;
      }

      to = value;
      continue;
    }

    if (['--lead', '--resume', '--force'].includes(arg)) {
      continue;
    }

    // A typo in --to must never fall back to the original destination.
    if (id !== null || arg.startsWith('-')) {
      return usage;
    }

    id = arg;
  }

  return id ? { id, to, error: null } : usage;
}

// Only on an explicit ask: the same text to the same target (or --to <t>), logged as a new send
// that names the one it repeats.
export async function resendCommand(
  argv,
  run,
  {
    backend = null,
    sendFn = null,
    rexProbe = rexMod.rexProbe,
    rexIo = rexMod.REX_IO,
    liveElsewhere = liveClaudeSessions,
  } = {}
) {
  const parsed = parseResendArgs(argv);

  if (parsed.error) {
    process.exitCode = 2;

    return parsed.error;
  }

  const { id, to } = parsed;

  // Look once more first: a long turn can take a send after it was judged lost.
  verifyPending({ probe: probeOf(run, { rexProbe, rexIo }), recheck: true });

  const old = sends().find((s) => s.id === id);

  if (!old) {
    process.exitCode = 1;

    return `no send ${id ?? '(none given)'}: ${herdCmd(backend)} sends --all lists them`;
  }

  if (old.state === 'held') {
    process.exitCode = 1;

    return `${id} is still held. Wait for delivery or cancel it with herd sends --ack ${id}`;
  }

  if (isDelivering(old)) {
    process.exitCode = 1;

    return `${id} is already being delivered. Check the conversation before retrying.`;
  }

  if (old.state === 'accepted' && !argv.includes('--force')) {
    process.exitCode = 1;

    return `${id} was accepted (${old.evidence ?? 'receipt found'}); add --force to send it again`;
  }

  const oldBackend = old.backend ?? 'herdr';

  if (backend && oldBackend !== backend) {
    process.exitCode = EXIT.wrongBackend;

    return (
      `herd resend: ${id} went through ${oldBackend} and herd is on ${backend}; nothing was done ` +
      `(${herdCmd(oldBackend)} resend ${id})`
    );
  }

  if (oldBackend !== 'herdr' && oldBackend !== 'rex') {
    process.exitCode = EXIT.notYetBuilt;

    return `herd resend: not yet built for ${oldBackend}; ${id} went through ${oldBackend}`;
  }

  const target = to ?? old.target;
  const targetOwner = addressBackend(target);

  if (targetOwner === null) {
    process.exitCode = 2;

    return `herd resend: ${target} is not a valid rex address; nothing was done`;
  }

  if (targetOwner !== oldBackend) {
    process.exitCode = EXIT.wrongBackend;

    return (
      `herd resend: ${target} is a ${targetOwner} address and ${id} went through ${oldBackend}; ` +
      'nothing was done'
    );
  }

  let body;

  try {
    body = textOfSend(id);
  } catch {
    process.exitCode = 1;

    return `herd resend: saved text for ${id} is missing; nothing was sent`;
  }

  const flags = ['--lead', '--resume'].filter((f) => argv.includes(f));

  // The sender's condition holds for the second try too; naming a target with --to drops it.
  if (old.expected && !to) {
    flags.push('--expect-session', old.expected);
  } else if (old.expected) {
    process.stderr.write(
      `warning: --to ${oneLine(to)} retries without --expect-session ${oneLine(old.expected)}\n`
    );
  }

  // `--` keeps a saved text that ends in a flag-like word from reading as a misplaced flag.
  const resendArgv = [...flags, target, '--', body];
  const prevResend = process.env.HERD_RESEND_OF;

  process.env.HERD_RESEND_OF = id;

  try {
    if (sendFn) {
      return await sendFn(resendArgv);
    }

    if (oldBackend === 'rex') {
      return await rexSend(resendArgv, { io: rexIo, liveElsewhere });
    }

    return await send(resendArgv, run);
  } finally {
    if (prevResend === undefined) {
      delete process.env.HERD_RESEND_OF;
    } else {
      process.env.HERD_RESEND_OF = prevResend;
    }
  }
}
