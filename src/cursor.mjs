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
  const book = { path, cursors: new Map(), unseen: new Set() };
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
      book.unseen.add(entry.key);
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
    return typeof entry.key === 'string' ? entry : null;
  }

  const valid = typeof entry?.session === 'string' && Number.isFinite(entry.at);

  return valid && Number.isFinite(entry.recordedAt) ? entry : null;
}

function append(book, entry) {
  mkdirSync(dirname(book.path), { recursive: true });
  appendFileSync(book.path, `${JSON.stringify(entry)}\n`);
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

  append(book, advance);
  book.cursors.set(session, advance);

  return advance;
}

// Notes that herd saw this finished turn unseen, once.
function noteUnseen(book, key, now) {
  if (!book.unseen.has(key)) {
    append(book, { how: 'unseen', key, recordedAt: now });
    book.unseen.add(key);
  }
}

// Enough of a transcript's end to hold its last timestamped rows, even after a long tool result.
const NEWEST_BYTES = 1024 * 1024;

/**
 * The newest timestamped row of a transcript: `{ at, turn }`, `turn` its uuid when it has one.
 * Null when there is none to read. Rows without a time (titles, settings) don't count.
 */
export function newestTurnOf(path) {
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

  let newest = null;

  for (const line of text.split('\n')) {
    const row = stamped(line);

    if (row && (!newest || row.at >= newest.at)) {
      newest = row;
    }
  }

  return newest;
}

function stamped(line) {
  let record;

  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }

  const at = Date.parse(record?.timestamp ?? record?.created_at ?? '');

  return Number.isFinite(at) ? { at, turn: record.uuid ?? record.id ?? null } : null;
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
 * Whether the user has read everything a finished session produced: `{ read, since, why }`.
 *
 * Herdr bumps `turn` when a turn starts, so `seen >= turn` alone may only mean a look while it
 * was still working. The mark moves the cursor only when it must have come after the answer:
 * herd saw this finished turn unseen before and now it is seen, or its tab is on screen now.
 * `since` is when herd first recorded the cursor at this point.
 */
export function readStateOf(row, detail, context) {
  const { book, now, onScreen = false, newest = newestTurnOf(row.path) } = context;

  if (!row.session) {
    return { read: false, since: null, why: 'no session to keep a read cursor for' };
  }

  if (!newest) {
    return { read: false, since: null, why: "can't read when its transcript last moved" };
  }

  const mark = herdrMark(detail);
  const key = mark ? `${row.address}:${row.session}:${mark.turn}` : null;

  if (mark && mark.seen < mark.turn) {
    noteUnseen(book, key, now);
  } else if (mark && (onScreen || book.unseen.has(key))) {
    const how = onScreen ? 'on screen' : 'herdr.seen';

    advanceCursor(book, row.session, newest, { how, terminal: row.address, now });
  }

  const cursor = book.cursors.get(row.session);

  if (cursor && newest.at <= cursor.at) {
    return { read: true, since: cursor.recordedAt, why: null };
  }

  if (mark && mark.seen >= mark.turn) {
    return { read: false, since: null, why: 'seen, maybe only mid-turn; herd ack it once read' };
  }

  return { read: false, since: null, why: 'unread' };
}

export const closedPath = () => join(stateDir(), 'closed.jsonl');

/** Appends one tidy close to closed.jsonl: which session, where its transcript is, and why. */
export function recordClosed(entry, path = closedPath()) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}
