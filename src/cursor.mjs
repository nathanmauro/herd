// The read cursor: per session, the newest transcript turn the user has seen or acted on. A
// session is read when nothing in its transcript is newer than its cursor, tab open or closed.
//
// Herdr.app already marks what the user has looked at: the `herdr.seen` label holds the
// terminal's turn count when it was last on screen. That mark dies with the tab, so herd copies
// it onto the session as a cursor whenever it reads the window and can prove the look came after
// the answer (see readStateOf). `herd ack` moves it by hand (the result was read back to him,
// say). Nothing is written into transcripts.
//
// cursor.jsonl is append-only. An advance: { session, at, turn, how, terminal, recordedAt }, `at`
// the newest transcript time then read and `recordedAt` when herd recorded it. An unseen note:
// { how: 'unseen', key, recordedAt }, a finished turn herd watched sit unseen.
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stateDir } from './outbox.mjs';
import { readTail } from './transcripts/transcript.mjs';

export const cursorPath = () => join(stateDir(), 'cursor.jsonl');

/**
 * The read book from cursor.jsonl: `cursors`, each session's newest advance, and `unseen`, the
 * finished turns herd has watched sit unseen (`terminal:session:turn`). Bad lines are skipped.
 */
export function openBook(path = cursorPath()) {
  const book = { path, cursors: new Map(), unseen: new Map() };
  let text;

  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      return book;
    }

    throw e;
  }

  for (const line of text.split('\n')) {
    const entry = parsed(line);

    if (entry?.how === 'unseen') {
      book.unseen.set(entry.key, entry);
    } else if (entry && !(book.cursors.get(entry.session)?.at >= entry.at)) {
      book.cursors.set(entry.session, entry);
    }
  }

  return book;
}

function parsed(line) {
  let entry;

  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }

  if (entry?.how === 'unseen') {
    const snapshot = Number.isFinite(entry.at) && Number.isFinite(entry.recordedAt);

    return typeof entry.key === 'string' && snapshot ? entry : null;
  }

  const valid = typeof entry?.session === 'string' && Number.isFinite(entry.at);

  return valid && Number.isFinite(entry.recordedAt) ? entry : null;
}

// These logs hold session ids, tab names and transcript paths: readable by their owner only, like
// the rest of herd's state.
function appendRow(path, row) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

/**
 * Moves `session`'s cursor to `newest` ({ at, turn }) unless it is already there or past it.
 * Returns the cursor in force afterwards.
 */
export function advanceCursor(book, session, newest, { how, terminal, now }) {
  const held = book.cursors.get(session);

  if (held && held.at >= newest.at) {
    return held;
  }

  const advance = {
    session,
    at: newest.at,
    turn: newest.turn,
    how,
    terminal,
    recordedAt: now,
  };

  appendRow(book.path, advance);
  book.cursors.set(session, advance);

  return advance;
}

// Notes, once, that herd saw this finished turn unseen, with the newest row it had then: a
// later look can only have covered that much.
function noteUnseen(book, key, newest, now) {
  if (!book.unseen.has(key)) {
    const note = { how: 'unseen', key, at: newest.at, turn: newest.turn, recordedAt: now };

    appendRow(book.path, note);
    book.unseen.set(key, note);
  }
}

// Enough of a transcript's end to hold its last rows, even after a long tool result.
const NEWEST_BYTES = 1024 * 1024;

// A row stamped this far ahead of the clock is a bad stamp, not a time to trust.
const FUTURE_MS = 5 * 60 * 1000;

// Rows a person reads: prompts, answers, tool traffic. Claude appends `system` rows (hook
// summaries, turn length, away recaps) after a turn ends; those don't make it unread.
const NOT_CONTENT = new Set(['system', 'summary', 'api-request', 'permission-mode']);

/**
 * The last content row of a transcript in file order: `{ at, turn }`, `turn` its uuid when it
 * has one. Null when there is none to read, or when its stamp is in the future.
 */
export function newestTurnOf(path, now = Date.now()) {
  if (!path) {
    return null;
  }

  let text;

  try {
    const size = statSync(path).size;

    text = readTail(path, Math.max(0, size - NEWEST_BYTES), size).text;
  } catch {
    return null;
  }

  const rows = text.split('\n').map(contentRow).filter(Boolean);
  const newest = rows.at(-1) ?? null;

  return newest && newest.at <= now + FUTURE_MS ? newest : null;
}

function contentRow(line) {
  let record;

  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }

  const at = Date.parse(record?.timestamp ?? record?.created_at ?? '');

  if (!Number.isFinite(at) || NOT_CONTENT.has(record.type)) {
    return null;
  }

  return { at, turn: record.uuid ?? record.id ?? null };
}

// Whether `cursor` covers `newest`: the same row by id when both have one, else by time.
function covers(cursor, newest) {
  if (cursor.turn && newest.turn) {
    return cursor.turn === newest.turn;
  }

  return newest.at <= cursor.at;
}

/**
 * Herdr.app's mark for a terminal: its turn count (bumped when a turn starts) and `seen`, the
 * count when it was last on screen. Null when either can't be read.
 */
export function herdrMark(detail) {
  const turn = Number(detail?.turn);
  const seen = Number(detail?.labels?.['herdr.seen'] ?? 0);

  return Number.isInteger(turn) && turn > 0 && Number.isFinite(seen) ? { turn, seen } : null;
}

/**
 * Whether the user has read everything a finished session produced: `{ read, since, how, why }`.
 *
 * Herdr bumps `turn` when a turn starts, so `seen >= turn` alone may only mean a look while it
 * was still working, and a selected tab isn't a person looking. The mark moves the cursor only
 * when herd saw this finished turn unseen before, it is seen now, and someone used the Mac
 * since (`idleMs`, from HIDIdleTime). It moves only as far as herd's note of that turn: rows
 * written after it stay unread. `since` is when herd recorded the cursor at this point.
 */
export function readStateOf(row, detail, context) {
  const { book, now, idleMs = null } = context;
  const newest = context.newest === undefined ? newestTurnOf(row.path, now) : context.newest;

  if (!row.session) {
    return unread('no session to keep a read cursor for');
  }

  if (!newest) {
    return unread("can't read its transcript's last row");
  }

  const mark = herdrMark(detail);
  const key = mark ? `${row.address}:${row.session}:${mark.turn}` : null;
  const note = key ? book.unseen.get(key) : null;

  if (mark && mark.seen < mark.turn) {
    noteUnseen(book, key, newest, now);
  } else if (mark && note && Number.isFinite(idleMs) && idleMs < now - note.recordedAt) {
    advanceCursor(book, row.session, note, { how: 'herdr.seen', terminal: row.address, now });
  }

  const cursor = book.cursors.get(row.session);

  if (cursor && covers(cursor, newest)) {
    return { read: true, since: cursor.recordedAt, how: cursor.how, why: null };
  }

  if (mark && mark.seen >= mark.turn) {
    return unread('seen in Herdr, but not provably after its answer; herd ack it once read');
  }

  return unread('unread');
}

const unread = (why) => ({ read: false, since: null, how: null, why });

/** Time since the last keyboard or mouse input on this Mac, in ms; null when unreadable. */
export function hidIdleMs(run) {
  try {
    const out = run('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], 5000);
    const ns = Number(/"HIDIdleTime" = (\d+)/.exec(out)?.[1]);

    return Number.isFinite(ns) ? ns / 1e6 : null;
  } catch {
    return null;
  }
}

export const closedPath = () => join(stateDir(), 'closed.jsonl');

/** Appends one tidy close to closed.jsonl: which session, where its transcript is, and why. */
export function recordClosed(entry, path = closedPath()) {
  appendRow(path, entry);
}

/** How many closes closed.jsonl records at or after `since`. */
export function closedSince(since, path = closedPath()) {
  let text;

  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      return 0;
    }

    throw e;
  }

  return text.split('\n').filter((line) => closedAt(line) >= since).length;
}

function closedAt(line) {
  try {
    return JSON.parse(line).at ?? -Infinity;
  } catch {
    return -Infinity;
  }
}

export const settledPath = () => join(stateDir(), 'settled.jsonl');

/**
 * Appends one settle to settled.jsonl: a tab tidy put away, or one it first saw put away by hand.
 * { at, tabId, address, session, how: 'settled' | 'seen settled', ... }.
 */
export function recordSettled(entry, path = settledPath()) {
  appendRow(path, entry);
}

/**
 * Each tab's newest settle from settled.jsonl, by tab id. Bad lines are skipped; a missing file
 * is an empty ledger.
 */
export function settledBook(path = settledPath()) {
  const book = new Map();
  let text;

  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      return book;
    }

    throw e;
  }

  for (const line of text.split('\n')) {
    const entry = jsonOf(line);

    if (entry?.tabId && Number.isFinite(entry.at)) {
      book.set(entry.tabId, entry);
    }
  }

  return book;
}

function jsonOf(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
