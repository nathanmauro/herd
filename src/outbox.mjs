// The send outbox: every `herd send` is written down before anything is typed, then followed to
// a verdict. One append-only JSONL of events (a `send` row, then `state` rows), folded by id; the
// full text sits beside it so a long message survives a preview's clip.
//
//   sent      typed, no receipt yet
//   queued    the target took it mid-turn (Claude enqueue row, agy "queued messages", hc working)
//   accepted  found as a user turn in the target's transcript
//   failed    never delivered: refused before typing, or typed into a shell
//   lost      no receipt anywhere after the timeout
//   held      refused before typing because the target had a dialog open (a picker, a
//             permission prompt); the drainer types it once the dialog closes (held.mjs)
//
// A later receipt upgrades failed or lost to accepted; nothing ever moves an accepted send.
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { skipRow, textOf } from './transcripts/search-shape.mjs';
import {
  ANTIGRAVITY_ROOTS,
  CODEX_HOMES,
  claudeRoots,
  readTail,
} from './transcripts/transcript.mjs';

export const STATES = ['sent', 'queued', 'accepted', 'failed', 'lost', 'held'];
export const PENDING = new Set(['sent', 'queued']);

// A Claude prompt typed while idle lands in seconds; one queued mid-turn lands at the next tool
// boundary; agy holds its queue until the whole turn ends, which can run for an hour.
const SENT_LOST_MS = Number(process.env.HERD_SEND_LOST_MS ?? 10 * 60 * 1000);
const QUEUED_LOST_MS = Number(process.env.HERD_QUEUED_LOST_MS ?? 2 * 60 * 60 * 1000);

// hc send can take 90 seconds. Leave time for receipt checks, then allow an explicit retry
// if the drainer stopped before it could log a verdict.
const CLAIM_MS = 2 * 60 * 1000;

export function isDelivering(send, now = Date.now()) {
  if (!send?.claim || send.state !== 'sent') {
    return false;
  }

  return now - Date.parse(send.deliveredAt ?? send.stateAt) < CLAIM_MS;
}

// The log tail a fold reads. Days of sends fit in far less; older rows are history only.
const FOLD_BYTES = 4 * 1024 * 1024;
const SCAN_BYTES = 16 * 1024 * 1024;
const PREVIEW = 120;
const DAY_MS = 24 * 60 * 60 * 1000;
const CODEX_LOOKBACK_MS = 14 * DAY_MS;
const LATE_MS = DAY_MS;

export function stateDir() {
  return process.env.HERD_STATE_DIR ?? join(homedir(), '.local/state/herd');
}

const logPath = () => join(stateDir(), 'sends.jsonl');
const textPath = (id) => join(stateDir(), 'texts', `${id}.txt`);

export function hashOf(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function newId(now) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').slice(2, 15);

  return `s${stamp}-${randomBytes(2).toString('hex')}`;
}

// One line per write with O_APPEND: concurrent herd processes interleave whole rows.
function append(row) {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  appendFileSync(logPath(), `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

// Writes the text and the `send` row before hc types anything, so even a crash mid-send leaves
// a record to verify.
export function record(fields, now = Date.now()) {
  const id = fields.id ?? newId(now);

  mkdirSync(join(stateDir(), 'texts'), { recursive: true, mode: 0o700 });
  writeFileSync(textPath(id), fields.text, { mode: 0o600 });

  const { text, ...rest } = fields;
  const preview = text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW);

  append({
    event: 'send',
    id,
    at: new Date(now).toISOString(),
    state: 'sent',
    sha: hashOf(text),
    preview,
    chars: text.length,
    ...rest,
  });

  return id;
}

export function mark(id, state, evidence, extra = {}) {
  if (!STATES.includes(state)) {
    throw new Error(`unknown send state ${state}`);
  }

  append({ event: 'state', id, at: new Date().toISOString(), state, evidence, ...extra });
}

// Only the first claim after a hold wins, even if two drainers read the same hold.
// A crash from here on must leave an unconfirmed send, never an automatic retry.
export function claimHeld(id, extra) {
  const claim = randomBytes(12).toString('hex');

  mark(id, 'sent', 'delivery started, acceptance unconfirmed', { ...extra, claim });

  return sends().some((s) => s.id === id && s.state === 'sent' && s.claim === claim);
}

// A single ack row cancels a hold. An attempt already under way can still earn a receipt.
export function ack(id, note = '') {
  append({ event: 'ack', id, at: new Date().toISOString(), note });
}

const CANCELLED = 'cancelled; nothing was typed';

function cancelHold(send, at) {
  send.state = 'failed';
  send.stateAt = at;
  send.evidence = CANCELLED;
  send.refused = true;
  send.cancelled = true;
  send.history.push({ at, state: 'failed' });
}

// hc has just refused to type. The sender may have cancelled while hc was answering.
export function holdUnlessCancelled(id, evidence) {
  const current = sends().find((s) => s.id === id);

  if (current?.acked || current?.state === 'failed') {
    mark(id, 'failed', CANCELLED, { refused: true, cancelled: true });

    return false;
  }

  mark(id, 'held', evidence);

  // Include a cancellation between the read and the append in the result we report.
  return !sends().some((s) => s.id === id && s.cancelled);
}

// hc refusals that come back before anything is typed, and spawn errors where hc never ran.
// Other transport errors (a timeout) may have typed part of the text, so they stay `sent`.
const REFUSED_KINDS = new Set(['blocked', 'not_found', 'invalid']);
const SPAWN_CODES = new Set(['ENOENT', 'EACCES']);

// Why a send's transport problem proves nothing was typed, or null when it does not.
export function untypedBy(problem) {
  const raw = String(problem ?? '').trim();

  if (SPAWN_CODES.has(raw)) {
    return `hc could not start (${raw}: not on this PATH?); nothing was typed`;
  }

  // hc's structured error is its last stderr line; a warning may come before it.
  const last = raw.split('\n').at(-1).trim();
  let error = null;

  try {
    error = JSON.parse(last)?.error ?? null;
  } catch {
    return null;
  }

  if (!error || !REFUSED_KINDS.has(error.kind)) {
    return null;
  }

  // hc's hint offers --force, which would type into another agent's dialog: left out.
  const hint = error.hint ? ` (${error.hint.replace(/,? or --force$/, '')})` : '';

  return `hc refused, ${error.kind}: ${error.message ?? 'no message'}; nothing was typed${hint}`;
}

export function textOfSend(id) {
  return readFileSync(textPath(id), 'utf8');
}

function readLogTail() {
  let file;

  try {
    file = statSync(logPath());
  } catch {
    return [];
  }

  const start = Math.max(0, file.size - FOLD_BYTES);
  const fd = openSync(logPath(), 'r');
  const buffer = Buffer.alloc(file.size - start);

  readSync(fd, buffer, 0, buffer.length, start);
  closeSync(fd);

  const lines = buffer.toString('utf8').split('\n');

  // A clipped first line is a row that started before the tail.
  return (start > 0 ? lines.slice(1) : lines).flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

// Every send in the tail, oldest first, with its current state and the evidence for it.
export function sends() {
  const byId = new Map();

  for (const row of readLogTail()) {
    if (row.event === 'send') {
      byId.set(row.id, { ...row, history: [{ at: row.at, state: row.state }] });
      continue;
    }

    const send = byId.get(row.id);

    if (send && row.event === 'ack') {
      send.acked = row.at;

      if (send.state === 'held') {
        cancelHold(send, row.at);
      }

      continue;
    }

    // Nothing moves an accepted send, nor one refused before anything was typed: a receipt
    // logged for it later was another send's delivery.
    if (
      !send ||
      row.event !== 'state' ||
      (row.claim && send.state !== 'held') ||
      send.state === 'accepted' ||
      (send.refused && send.state === 'failed')
    ) {
      continue;
    }

    const { event, id, at, state: logged, evidence: given, ...extra } = row;

    // An ack and the new hold can land in either order. Neither may leave a hidden retry.
    if (logged === 'held' && (send.acked || send.state === 'failed')) {
      cancelHold(send, at);
      continue;
    }

    let state = logged;
    let evidence = given;

    // Older herd logged an hc refusal or a spawn failure as `sent`, so the verifier later called
    // it lost and a sender resent it. Read those rows as what they were.
    const untyped = state === 'sent' ? untypedBy(evidence) : null;

    if (untyped) {
      state = 'failed';
      evidence = untyped;
      extra.refused = true;
    }

    // A verdict ends the claim even when delivery is still unconfirmed (also called sent).
    delete send.claim;
    Object.assign(send, extra, { state, evidence, stateAt: at });
    send.history.push({ at, state });
  }

  return [...byId.values()];
}

// ---- Receipts -------------------------------------------------------------------------------

const ENVELOPE = /^<hc from="([^"]*)"(?: reach="[^"]*")?>([\s\S]*)<\/hc>$/;
const squash = (s) => s.replace(/\s+/g, ' ').trim();

// Claude Code wraps a long paste typed mid-turn: <pasted_content id="42a7">…</pasted_content …>.
const PASTED = /^<pasted_content\b[^>]*>([\s\S]*)<\/pasted_content\b[^>]*>$/;

// The text a target saw, without the envelope hc adds for terminal-to-terminal sends.
export function unwrap(prompt) {
  const outer = prompt.trim();
  const trimmed = (PASTED.exec(outer)?.[1] ?? outer).trim();
  const tagged = ENVELOPE.exec(trimmed);

  return tagged
    ? { from: tagged[1].split(' ')[0], body: tagged[2] }
    : { from: null, body: trimmed };
}

// A backfilled text keeps shell parts it could not expand (`$(date)`) as HOLE; the literal
// pieces between holes must then appear in order.
export const HOLE = '\u0000';

export function sameText(prompt, text) {
  const seen = squash(unwrap(prompt).body);

  if (text.includes(HOLE)) {
    return piecesInOrder(seen, text);
  }

  const sent = squash(text);

  if (seen === sent) {
    return true;
  }

  // A long message can arrive with a line hc or the agent added around it.
  return sent.length >= 40 && seen.includes(sent);
}

function piecesInOrder(seen, text) {
  const pieces = text
    .split(HOLE)
    .map(squash)
    .filter((piece) => piece.length >= 8);
  let from = 0;

  for (const piece of pieces) {
    const at = seen.indexOf(piece, from);

    if (at < 0) {
      return false;
    }

    from = at + piece.length;
  }

  return pieces.length > 0;
}

// Claude's queue rows, as its transcripts use them:
//   enqueue  typed mid-turn, waiting for a tool boundary
//   remove   taken off the queue at a tool boundary and handed to the model (a queued_command
//            attachment carries the same text, written beside it)
//   dequeue  taken as the next turn (a user row follows)
//   popAll   pulled back into the editor: not delivered, not lost either
const QUEUE_KINDS = { enqueue: 'queued', remove: 'accepted' };

// What a transcript row says the target took, and how far it got:
//   accepted  a user turn, or a mid-turn message Claude handed to the model
//   queued    Claude's enqueue row: waiting for the turn to reach a tool boundary
// `twin`: rows that record the same intake twice share a twin kind, so they get one key.
export function intakeOf(row, program) {
  if (!row || typeof row !== 'object') {
    return null;
  }

  if (row.type === 'queue-operation') {
    const kind = QUEUE_KINDS[row.operation];

    if (!kind || typeof row.content !== 'string') {
      return null;
    }

    return kind === 'accepted'
      ? { kind, text: row.content, twin: 'mid-turn' }
      : { kind, text: row.content };
  }

  if (row.type === 'attachment' && row.attachment?.type === 'queued_command') {
    const text = promptText(row.attachment.prompt);

    return text === null ? null : { kind: 'accepted', text, twin: 'mid-turn' };
  }

  if (skipRow(row) || row.metadata?.inherited_user_message || row.isReplay) {
    return null;
  }

  const guess = program ?? programOfRow(row);

  if (guess === 'codex') {
    const text = codexUserText(row);

    return text === null ? null : { kind: 'accepted', text, twin: 'codex-user' };
  } else if (guess === 'antigravity') {
    if (row.type !== 'USER_INPUT' || typeof row.step_index !== 'number') {
      return null;
    }
  } else if (
    row.type !== 'user' ||
    row.message?.role !== 'user' ||
    (row.origin?.kind && row.origin.kind !== 'human') ||
    (Array.isArray(row.message.content) &&
      row.message.content.some((part) => part?.type === 'tool_result'))
  ) {
    return null;
  }

  return { kind: 'accepted', text: textOf(row, 'human').join('\n').trim() };
}

// A queued prompt's text: a string, or content blocks when it carries images.
function promptText(prompt) {
  if (typeof prompt === 'string') {
    return prompt;
  }

  if (!Array.isArray(prompt)) {
    return null;
  }

  return prompt
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

// A Codex user turn's text, or null for any other row. Each turn is written twice: a
// response_item message, plus `event_msg user_message` (before 0.174) or an `item_completed`
// UserMessage (0.174 on).
function codexUserText(row) {
  const payload = row.payload;

  if (row.type === 'event_msg' && payload?.type === 'user_message') {
    return String(payload.message ?? '');
  }

  if (
    row.type === 'event_msg' &&
    payload?.type === 'item_completed' &&
    payload.item?.type === 'UserMessage'
  ) {
    const parts = Array.isArray(payload.item.content) ? payload.item.content : [];

    return parts
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
      .trim();
  }

  if (row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
    return textOf(row, 'human').join('\n').trim();
  }

  return null;
}

function programOfRow(row) {
  if (typeof row.step_index === 'number') {
    return 'antigravity';
  }

  return typeof row.payload === 'object' && row.payload !== null ? 'codex' : 'claude';
}

// A transcript row's identity across reads: Claude rows carry a uuid; others, time and text.
function keyOf(row, intake) {
  return row.uuid ?? `${row.timestamp ?? row.created_at ?? row.step_index}:${hashOf(intake.text)}`;
}

function rowTime(row) {
  return Date.parse(row?.timestamp ?? row?.created_at ?? '');
}

// Rows that record one intake twice: Claude's `remove` and its queued_command attachment (the
// attachment carries the enqueue time, the remove the hand-over, so a whole turn apart), and
// Codex's two records of one user turn (written within milliseconds).
const TWIN_MS = { 'mid-turn': 6 * 60 * 60 * 1000, 'codex-user': 2000 };

// Every intake in `lines`, in order, as { kind, text, at, key }; `at` is null for a row with no
// time. Twins share the first one's key, so one delivery never confirms two sends.
export function intakesIn(lines, program) {
  const out = [];
  const unpaired = new Map();

  for (const line of lines) {
    if (!line) {
      continue;
    }

    let row;

    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }

    const intake = intakeOf(row, program);

    if (!intake) {
      continue;
    }

    const time = rowTime(row);
    const entry = {
      kind: intake.kind,
      text: intake.text,
      at: Number.isNaN(time) ? null : time,
      key: keyOf(row, intake),
      uuid: Boolean(row.uuid),
    };

    if (intake.twin) {
      pairTwin(unpaired, entry, intake.twin, row.type);
    }

    out.push(entry);
  }

  return out;
}

function pairTwin(unpaired, entry, twin, source) {
  const id = `${twin}:${hashOf(squash(unwrap(entry.text).body))}`;
  const waiting = unpaired.get(id) ?? [];
  const near = (other) =>
    other.source !== source &&
    (entry.at === null ||
      other.entry.at === null ||
      Math.abs(entry.at - other.entry.at) <= TWIN_MS[twin]);
  const mate = waiting.findIndex(near);

  // The pair takes the uuid key when one has it: older herd logged the attachment's uuid as the
  // receipt, and it must stay spoken for.
  if (mate >= 0) {
    const other = waiting[mate].entry;
    const key = entry.uuid && !other.uuid ? entry.key : other.key;

    entry.key = key;
    other.key = key;
    waiting.splice(mate, 1);
  } else {
    waiting.push({ entry, source });
  }

  unpaired.set(id, waiting);
}

// The best intake of `text` in `lines` at or after `since`: accepted beats queued. Rows without
// a time (agy steps) count only when the scan started at the send's own bookmark.
// `used`: receipt keys already credited to other sends. `from`: when set, only a turn in that
// sender's own hc envelope counts (the global check, where another pane's turn could match).
export function receiptIn(
  lines,
  { text, since, program, timeless = false, used = null, from = null }
) {
  let best = null;

  for (const intake of intakesIn(lines, program)) {
    if (intake.at === null ? !timeless : intake.at < since - 2000) {
      continue;
    }

    if (!sameText(intake.text, text) || used?.has(intake.key)) {
      continue;
    }

    if (from && unwrap(intake.text).from !== from) {
      continue;
    }

    const found = { kind: intake.kind, at: intake.at, key: intake.key };

    if (intake.kind === 'accepted') {
      return found;
    }

    best = found;
  }

  return best;
}

// The send's own transcript from its bookmark: the cheap check every herd call can afford.
export function receiptAtBookmark(send, text, used = null) {
  if (!send.transcript) {
    return null;
  }

  let file;

  try {
    file = statSync(send.transcript);
  } catch {
    return null;
  }

  // A rewritten or replaced file invalidates the byte offset: read it all, by time.
  const same = !send.ino || send.ino === file.ino;
  const offset = same && file.size >= (send.offset ?? 0) ? (send.offset ?? 0) : 0;
  const end = Math.min(file.size, offset + SCAN_BYTES);

  if (end <= offset) {
    return null;
  }

  const { text: appended } = readTail(send.transcript, offset, end);

  return receiptIn(appended.split('\n'), {
    text,
    since: Date.parse(send.at),
    program: send.program,
    timeless: offset > 0,
    used,
  });
}

// Every local transcript touched since `since`: Claude (all roots), Codex rollouts, agy.
export function transcriptsSince(since) {
  const out = [];

  const add = (path) => {
    try {
      if (statSync(path).mtimeMs >= since) {
        out.push(path);
      }
    } catch {
      // Gone between listing and stat.
    }
  };

  const seen = new Set();

  for (const root of claudeRoots()) {
    const projects = join(root, 'projects');

    for (const dir of safeList(projects)) {
      for (const name of safeList(join(projects, dir))) {
        const path = join(projects, dir, name);

        if (name.endsWith('.jsonl') && !seen.has(path)) {
          seen.add(path);
          add(path);
        }
      }
    }
  }

  // A rollout sits under the day its thread started, so a long-lived thread that took the send
  // today lives in an older folder. The mtime check above keeps only the touched ones.
  const day = new Date(since - CODEX_LOOKBACK_MS);

  for (const home of CODEX_HOMES) {
    for (let d = new Date(day); d <= new Date(); d.setDate(d.getDate() + 1)) {
      const dir = join(
        home,
        'sessions',
        String(d.getFullYear()),
        String(d.getMonth() + 1).padStart(2, '0'),
        String(d.getDate()).padStart(2, '0')
      );

      for (const name of safeList(dir)) {
        if (name.endsWith('.jsonl')) {
          add(join(dir, name));
        }
      }
    }
  }

  for (const root of ANTIGRAVITY_ROOTS) {
    for (const id of safeList(join(root, 'brain'))) {
      add(join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'));
    }
  }

  return out;
}

function safeList(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// Rows worth parsing: user turns and queue rows in all three formats. Everything else (tool
// output, assistant text) is most of a transcript's bytes and is skipped unparsed.
const INTAKE_HINT = /"type":"(user|USER_INPUT|queue-operation|attachment|event_msg|response_item)"/;

// Every user turn and queue row in every transcript touched since `since`, read once. The final
// check for a send and the backfill both match against it, so a send whose target was resumed,
// cleared into a new session or moved panes is still found.
export function intakeIndex(since, { paths, maxBytes = SCAN_BYTES } = {}) {
  const rows = [];

  for (const path of paths ?? transcriptsSince(since)) {
    let content;

    try {
      const size = statSync(path).size;

      content = readTail(path, Math.max(0, size - maxBytes), size).text;
    } catch {
      continue;
    }

    const lines = content.split('\n').filter((line) => INTAKE_HINT.test(line));

    for (const intake of intakesIn(lines, null)) {
      if (intake.text && !(intake.at !== null && intake.at < since - 2000)) {
        rows.push({ ...intake, path });
      }
    }
  }

  return rows;
}

// `used`: rows already credited to another send, so a repeated text needs a repeated turn.
// `unwrappedOnly`: reject `<hc from=…>` turns (for backends that never wrap sends in hc envelopes).
// `onlyPaths`: when set (a Set of transcript paths), restrict matches to those transcripts.
export function receiptAnywhere(
  text,
  since,
  index,
  used = null,
  from = null,
  { unwrappedOnly = false, onlyPaths = null, until = null } = {}
) {
  let best = null;

  for (const row of index) {
    const sender = unwrap(row.text).from;

    if (
      used?.has(row.key) ||
      (from && sender !== from) ||
      (unwrappedOnly && sender !== null) ||
      (onlyPaths && !onlyPaths.has(row.path)) ||
      (row.at !== null && row.at < since - 2000) ||
      (until !== null && row.at !== null && row.at > until) ||
      !sameText(row.text, text)
    ) {
      continue;
    }

    if (row.kind === 'accepted') {
      return row;
    }

    best = best ?? row;
  }

  return best;
}

// ---- Verifier -------------------------------------------------------------------------------

// Moves pending sends forward. `probe(send)` reports the target's pane now ({ shell, screen,
// gone }); it runs only for sends old enough to judge, since each costs an hc call. `recheck`
// also looks again at failed and lost sends from the last day, for a late or resumed delivery.
// Returns the sends whose state changed.
export function verifyPending({
  probe = null,
  now = Date.now(),
  all = sends(),
  recheck = false,
  recheckMs = DAY_MS,
} = {}) {
  const changed = [];
  // Let the drainer finish its attempt before a transcript scan can change its state.
  const due = all.filter((send) => {
    if (send.state === 'held' || isDelivering(send, now)) {
      return false;
    }

    return (
      PENDING.has(send.state) ||
      (recheck &&
        !send.refused &&
        now - Date.parse(send.at) < recheckMs &&
        send.state !== 'accepted')
    );
  });

  // Each transcript row confirms one send: a repeated text needs a repeated turn. An enqueue row
  // holding a queued send is spoken for too.
  const used = new Set(all.flatMap((send) => receiptsOf(send)));

  // One pass over every transcript since the oldest send that needs it, built on first use.
  let index = null;

  const indexFor = () => {
    index = index ?? intakeIndex(Math.min(...due.map((send) => Date.parse(send.at))));

    return index;
  };

  for (const send of due) {
    const next = judge(send, { probe, now, indexFor, used, all });

    if (next && next.state !== send.state) {
      [next.extra?.receipt, next.extra?.queuedOn].filter(Boolean).forEach((key) => used.add(key));

      mark(send.id, next.state, next.evidence, next.extra);
      changed.push({ ...send, ...next });
    }
  }

  return changed;
}

// The transcript rows a send holds: its receipt, and while it waits, the enqueue row it sits on.
function receiptsOf(send) {
  return [send.receipt, send.state === 'queued' ? send.queuedOn : null].filter(Boolean);
}

// Another non-refused send with the same text to a different target close in time: without an
// `<hc from=…>` envelope, a global transcript scan cannot tell which target took a turn.
function hasFanOutPeer(send, all) {
  if (!send.sha) {
    return false;
  }

  const at = Date.parse(send.at);

  return all.some(
    (other) =>
      other.id !== send.id &&
      !other.refused &&
      other.sha === send.sha &&
      other.target !== send.target &&
      Math.abs(Date.parse(other.at) - at) <= QUEUED_LOST_MS
  );
}

function globalOptions(send, all, pane = null) {
  const isHerdr = !send.backend || send.backend === 'herdr';

  if (isHerdr) {
    return {
      from: send.via === 'resume' ? null : (send.from?.terminal ?? null),
      options: {},
    };
  }

  const onlyPaths =
    send.via !== 'resume' && hasFanOutPeer(send, all)
      ? new Set([send.transcript, pane?.transcript].filter(Boolean))
      : null;

  return {
    from: null,
    options: { unwrappedOnly: true, onlyPaths },
  };
}

function judge(send, { probe, now, indexFor, used, all = [] }) {
  let text;

  try {
    text = textOfSend(send.id);
  } catch {
    return { state: 'failed', evidence: 'its text file is missing' };
  }

  // A held send's clock starts when the drainer typed it, not when it was first refused.
  const typedAt = Date.parse(send.deliveredAt ?? send.at);
  const age = now - typedAt;
  const limit = send.state === 'queued' ? QUEUED_LOST_MS : SENT_LOST_MS;

  // Neither a matching PID nor the same words in a local transcript prove remote delivery.
  if ((send.backend ?? 'herdr') === 'herdr' && send.target?.includes('/')) {
    return PENDING.has(send.state) && age > limit
      ? {
          state: 'lost',
          evidence: 'no remote receipt available. Check the target before retrying.',
        }
      : null;
  }

  // A failed or lost send being looked at again: only a late turn anywhere changes it, and only
  // within a day of the send. A later turn with the same words is a new message, not this one.
  if (!PENDING.has(send.state)) {
    const { from, options } = globalOptions(send, all);
    const until = typedAt + LATE_MS;
    const found = receiptAnywhere(text, typedAt, indexFor(), used, from, { ...options, until });

    return found?.kind === 'accepted'
      ? {
          state: 'accepted',
          evidence: `late user turn in ${found.path}`,
          extra: { transcript: found.path, receipt: found.key },
        }
      : null;
  }

  // A send to an agent that had no transcript yet (a fresh session) is looked for in the one
  // its pane has now, by time.
  const pane = probe && (age > 30 * 1000 || !send.transcript) ? safeProbe(probe, send) : null;
  const adopted = !send.transcript && pane?.transcript;
  const watched = adopted ? { ...send, transcript: pane.transcript, offset: 0, ino: null } : send;
  const here = receiptAtBookmark(watched, text, used);

  if (here?.kind === 'accepted') {
    const extra = { receipt: here.key, ...(adopted ? { transcript: pane.transcript } : {}) };

    return { state: 'accepted', evidence: 'user turn in its transcript', extra };
  }

  if (here?.kind === 'queued' && send.state === 'sent') {
    return {
      state: 'queued',
      evidence: 'enqueued in its transcript',
      extra: { queuedOn: here.key },
    };
  }

  // A /clear or a rotation swaps the pane's session; an unread queue may go with it.
  const swapped = Boolean(pane?.session && send.session && pane.session !== send.session);

  // The agent quit under a queued or unread message: it will never read it.
  if (age <= limit && !pane?.shell && !pane?.gone && !swapped) {
    return null;
  }

  const { from, options } = globalOptions(send, all, pane);
  const anywhere = receiptAnywhere(text, typedAt, indexFor(), used, from, options);

  if (anywhere?.kind === 'accepted') {
    return {
      state: 'accepted',
      evidence: `user turn in ${anywhere.path}`,
      extra: { transcript: anywhere.path, receipt: anywhere.key },
    };
  }

  // A queued message lives only in the target's input queue: a restart drops it unread.
  const dropped =
    send.state === 'queued'
      ? `dropped while queued, a restart loses queued input (herd resend ${send.id}): `
      : '';

  if (swapped && age <= limit) {
    return {
      state: 'lost',
      evidence: `${dropped}${send.target} now runs session ${pane.session.slice(0, 8)}, not ${send.session.slice(0, 8)}; no receipt anywhere`,
    };
  }

  if (pane?.shell && /parse error|command not found/.test(pane.screen ?? '')) {
    return { state: 'failed', evidence: `typed into a shell: ${send.target} has no agent` };
  }

  if (pane?.shell || pane?.gone) {
    const why = pane.gone ? 'pane is gone' : 'agent exited';

    return { state: 'lost', evidence: `${dropped}${why} with no receipt in any transcript` };
  }

  return {
    state: 'lost',
    evidence: `no receipt in any transcript after ${Math.round(age / 60000)} min`,
  };
}

function safeProbe(probe, send) {
  try {
    return probe(send);
  } catch {
    return null;
  }
}
