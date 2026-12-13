// Map a terminal to a local Claude Code, Codex or Antigravity conversation and read new rows.
//
// A terminal maps to its session through its foreground pid: `hc get` names it, and Claude keeps
// ~/.claude/sessions/<pid>.json current (a /clear or a resume moves it to a new transcript).
// Antigravity holds ~/.gemini/antigravity-cli/presence/<id>.lock open on its root conversation.
// Codex keeps its thread id in the writer lock, resume/fork argv, or open rollout file.
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync } from './exec-node.mjs';
import { rootsByKind, transcriptRootsFrom } from './roots.mjs';

export const HOME = homedir();

const ROOTS = rootsByKind(transcriptRootsFrom(process.env, HOME));

export const CODEX_HOMES = ROOTS.codex;
export const ANTIGRAVITY_ROOTS = ROOTS.antigravity;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const SQLITE_ARGS = ['-cmd', '.timeout 2000', '-json'];

function sqliteJson(db, sql) {
  const out = tryExec('sqlite3', [...SQLITE_ARGS, db, sql], 3000);

  try {
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

export function fail(message) {
  process.stdout.write(JSON.stringify({ error: message }));
  process.exit(0);
}

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function tryExec(name, args, timeout = 5000) {
  return runSync(name, args, { timeout, stdio: ['ignore', 'pipe', 'ignore'] });
}

export function hcGet(address) {
  const out = tryExec('hc', ['get', address, '--json']);

  try {
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

export function programOf(foreground, detail = null) {
  const argv0 = foreground?.argv?.[0];
  const name = typeof argv0 === 'string' ? basename(argv0) : '';

  if (name === 'codex') {
    return 'codex';
  }

  if (name === 'agy' || name === 'antigravity') {
    return 'antigravity';
  }

  if (name === 'claude') {
    return 'claude';
  }

  if (detail?.status?.app === 'antigravity' || detail?.agent === 'antigravity') {
    return 'antigravity';
  }

  return null;
}

// Open-file names (`n` lines of `lsof -Fn`) per pid, kept a few seconds so one run that resolves
// many terminals asks lsof once. lsof's startup closes every fd up to the soft limit, ~250k
// close() calls under Herdr's 1M limit, so it runs under a small one: same output, 1/250 the
// syscalls.
const OPEN_FILES_MS = 3000;
const openFiles = new Map();

function lsofNames(pids) {
  const script = 'ulimit -n 256 && exec lsof -b -w -p "$1" -Fn';
  const out = tryExec('sh', ['-c', script, 'sh', pids.join(',')], 3000) ?? '';
  const byPid = new Map();
  let pid = null;

  for (const line of out.split('\n')) {
    if (line.startsWith('p')) {
      pid = line.slice(1);
      byPid.set(pid, []);
    } else if (pid && line.startsWith('n')) {
      byPid.get(pid).push(line);
    }
  }

  return byPid;
}

// One lsof for every pid not already fresh. Callers resolving many terminals prime first.
export function primeOpenFiles(pids) {
  const now = Date.now();
  const fresh = (pid) => now - (openFiles.get(pid)?.at ?? 0) < OPEN_FILES_MS;
  const want = [...new Set(pids.filter(Boolean).map(String))].filter((pid) => !fresh(pid));

  if (want.length === 0) {
    return;
  }

  const byPid = lsofNames(want);

  for (const pid of want) {
    openFiles.set(pid, { at: now, text: (byPid.get(pid) ?? []).join('\n') });
  }
}

function openFilesOf(pid) {
  if (!pid) {
    return '';
  }

  primeOpenFiles([pid]);

  return openFiles.get(String(pid))?.text ?? '';
}

const WRITER_LOCK = /^n.*\/thread-writer-locks\/([0-9a-f-]{36})\.lock$/;
const LOCK_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.lock$/;

// A Codex thread's id from the process that runs it: `codex resume|fork <id>` names it; a
// running thread holds <codex home>/thread-writer-locks/<id>.lock; a writing one has its rollout
// open. A fork's argv names the PARENT, so the lock is checked first.
function codexThreadOf(foreground) {
  const open = openFilesOf(foreground?.pid);

  for (const line of open.split('\n')) {
    const lock = WRITER_LOCK.exec(line);

    if (lock) {
      return lock[1];
    }
  }

  const argv = Array.isArray(foreground?.argv) ? foreground.argv : [];
  const verb = argv.findIndex((a) => a === 'resume' || a === 'fork');

  // A fork's argv names its parent: only its own lock or rollout can name it.
  const named =
    verb >= 0 && argv[verb] === 'resume' ? argv.slice(verb + 1).find((a) => UUID.test(a)) : null;

  if (named) {
    return UUID.exec(named)[0];
  }

  for (const line of open.split('\n')) {
    const rollout = /^n.*\/sessions\/.*rollout-.*-([0-9a-f-]{36})\.jsonl$/.exec(line);

    if (rollout) {
      return rollout[1];
    }
  }

  return codexServerThreadOf(foreground);
}

// Codex 0.174 on runs threads in a `codex app-server` process the TUI starts, so the TUI's own
// pid holds neither the lock nor the rollout. The thread is then one whose writer lock a
// process under this TUI holds (app-server -> daemon -> TUI), picked by pickCodexThread. A TUI
// that joined another's app-server owns no lock under it: unknown, never another pane's thread.
function codexServerThreadOf(foreground) {
  const pid = foreground?.pid ? String(foreground.pid) : null;
  const cwd = foreground?.cwd;

  if (!pid || !cwd) {
    return null;
  }

  const { holders, parents } = heldCodexThreads();
  const owned = [...holders]
    .filter(([, holder]) => descendsFrom(holder, pid, parents))
    .map(([id]) => id);

  if (owned.length === 0) {
    return null;
  }

  const ids = owned.map((id) => `'${id}'`).join(',');
  const sql = `select id, cwd, source, first_user_message as first from threads where id in (${ids})`;
  const threads = CODEX_HOMES.flatMap(
    (home) => sqliteJson(join(home, 'state_5.sqlite'), sql) ?? []
  );

  return pickCodexThread(threads, { cwd, argv: foreground.argv });
}

// Whether `pid` is `root` or sits under it within a few generations.
export function descendsFrom(pid, root, parents, depth = 4) {
  let at = String(pid);

  for (let i = 0; i <= depth && at; i += 1) {
    if (at === String(root)) {
      return true;
    }

    at = parents.get(at) ?? null;
  }

  return false;
}

// Held writer locks (thread id -> holder pid) and the parents of the holders and theirs, kept a
// few seconds: resolving many Codex panes asks once. A stale lock file stays behind unheld.
const HELD_MS = 3000;
let heldMemo = { at: 0, holders: new Map(), parents: new Map() };

function heldCodexThreads() {
  if (Date.now() - heldMemo.at < HELD_MS) {
    return heldMemo;
  }

  const holders = new Map();

  for (const home of CODEX_HOMES) {
    const dir = join(home, 'thread-writer-locks');
    let names;

    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }

    const files = names.filter((name) => LOCK_FILE.test(name)).map((name) => join(dir, name));

    // lsof exits 1 when any file is not open; the ones that are still print.
    for (const [holder, lines] of lsofFields(files, [])) {
      for (const line of lines) {
        const lock = WRITER_LOCK.exec(line);

        if (lock) {
          holders.set(lock[1], holder);
        }
      }
    }
  }

  const parents = new Map();
  let wave = [...new Set(holders.values())];

  for (let generation = 0; generation < 4 && wave.length; generation += 1) {
    const found = lsofFields([], ['-a', '-p', wave.join(','), '-d', 'cwd']);

    wave = [];

    for (const [pid, , parent] of found) {
      if (parent && !parents.has(pid)) {
        parents.set(pid, parent);
        wave.push(parent);
      }
    }
  }

  heldMemo = { at: Date.now(), holders, parents };

  return heldMemo;
}

// `lsof -FpRn` over `files` or a `-p` selection: [pid, name lines, parent pid] per process.
function lsofFields(files, selection) {
  if (files.length === 0 && selection.length === 0) {
    return [];
  }

  const script = 'ulimit -n 256 && lsof -w -FpRn "$@" || true';
  const out = tryExec('sh', ['-c', script, 'sh', ...selection, ...files], 3000) ?? '';
  const rows = [];
  let row = null;

  for (const line of out.split('\n')) {
    if (line.startsWith('p')) {
      row = [line.slice(1), [], null];
      rows.push(row);
    } else if (row && line.startsWith('R')) {
      row[2] = line.slice(1);
    } else if (row && line.startsWith('n')) {
      row[1].push(line);
    }
  }

  return rows;
}

const squashed = (text) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();

// The one thread a Codex TUI runs, from the threads its own app-server holds: same cwd and top
// level (a subagent's source is JSON); when more than one fits and the TUI was launched with a
// prompt, the one opened with it. Still more than one: null, never a guess.
export function pickCodexThread(threads, { cwd, argv = [] }) {
  let fits = threads.filter(
    (thread) => thread.cwd === cwd && !String(thread.source ?? '').startsWith('{')
  );

  if (fits.length > 1) {
    const words = (Array.isArray(argv) ? argv.slice(1) : [])
      .filter((arg) => !arg.startsWith('-'))
      .map(squashed)
      .filter((arg) => arg.length >= 8);
    const opened = fits.filter((thread) =>
      words.some((word) => squashed(thread.first).startsWith(word))
    );

    fits = opened.length ? opened : fits;
  }

  return fits.length === 1 ? fits[0].id : null;
}

function cwdFromWorkspaceUris(raw) {
  try {
    const uris = JSON.parse(raw || '[]');
    const first = Array.isArray(uris) ? uris.find((u) => typeof u === 'string') : null;

    if (!first) {
      return '';
    }

    return first.startsWith('file://') ? fileURLToPath(first) : first;
  } catch {
    return '';
  }
}

// A conversation's title, cwd and parent, kept a few seconds: resolving one agy terminal asks for
// the same ids more than once, and primeAntigravityMeta asks for a whole run's ids at once.
const META_MS = 3000;
const metaMemo = new Map();

function metaRow(row) {
  return {
    title: row.title ?? '',
    cwd: cwdFromWorkspaceUris(row.workspace_uris),
    parent: row.parent ?? '',
  };
}

// One sqlite query per Antigravity root for every id not already fresh; an id no root knows is
// remembered as null.
export function primeAntigravityMeta(conversationIds) {
  const now = Date.now();
  const fresh = (id) => now - (metaMemo.get(id)?.at ?? 0) < META_MS;
  const ids = [...new Set(conversationIds.map((id) => String(id ?? '')))].filter(
    (id) => id && !fresh(id)
  );
  let missing = ids;

  for (const root of ANTIGRAVITY_ROOTS) {
    const db = join(root, 'conversation_summaries.db');

    if (missing.length === 0 || !existsSync(db)) {
      continue;
    }

    const list = missing.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
    const sql =
      `select conversation_id as id, title, workspace_uris, ` +
      `coalesce(parent_conversation_id, '') as parent ` +
      `from conversation_summaries where conversation_id in (${list})`;

    for (const row of sqliteJson(db, sql) ?? []) {
      metaMemo.set(row.id, { at: now, meta: metaRow(row) });
    }

    missing = missing.filter((id) => !fresh(id));
  }

  for (const id of missing) {
    metaMemo.set(id, { at: now, meta: null });
  }
}

export function antigravityMeta(conversationId) {
  const id = String(conversationId ?? '');

  if (!id) {
    return null;
  }

  primeAntigravityMeta([id]);

  return metaMemo.get(id)?.meta ?? null;
}

function pickRootConversation(ids) {
  if (ids.length <= 1) {
    return ids[0] ?? null;
  }

  for (const id of ids) {
    const meta = antigravityMeta(id);

    if (meta && !meta.parent) {
      return id;
    }
  }

  return ids[0];
}

// Antigravity holds presence/<id>.lock open for the root conversation of an agy process, even
// while subagent conversations open their own .db files alongside it.
function antigravityConversationOf(foreground) {
  const open = openFilesOf(foreground?.pid);

  for (const line of open.split('\n')) {
    const lock = /^n.*\/antigravity(?:-cli)?\/presence\/([0-9a-f-]{36})\.lock$/.exec(line);

    if (lock) {
      return lock[1];
    }
  }

  const argv = Array.isArray(foreground?.argv) ? foreground.argv : [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');

    if (arg === '--conversation' && UUID.test(String(argv[i + 1] ?? ''))) {
      return UUID.exec(String(argv[i + 1]))[0];
    }

    if (arg.startsWith('--conversation=') && UUID.test(arg)) {
      return UUID.exec(arg)[0];
    }
  }

  const dbs = [];

  for (const line of open.split('\n')) {
    const db = /^n.*\/antigravity(?:-cli)?\/conversations\/([0-9a-f-]{36})\.db$/.exec(line);

    if (db && !dbs.includes(db[1])) {
      dbs.push(db[1]);
    }
  }

  return pickRootConversation(dbs);
}

const AGY_OPEN_ID =
  /^n.*\/antigravity(?:-cli)?\/(?:presence|conversations)\/([0-9a-f-]{36})\.(?:lock|db)$/;

// For a batch of terminals, use one lsof for every
// Codex and agy pid and one meta query per Antigravity root, instead of each per terminal.
export function primeSessions(details) {
  const pids = details
    .filter((d) => {
      const prog = programOf(d?.foreground ?? null, d);

      return prog === 'codex' || prog === 'antigravity';
    })
    .map((d) => d?.foreground?.pid);

  primeOpenFiles(pids);

  const ids = [];

  for (const pid of pids) {
    for (const line of openFilesOf(pid).split('\n')) {
      const id = AGY_OPEN_ID.exec(line)?.[1];

      if (id) {
        ids.push(id);
      }
    }
  }

  primeAntigravityMeta(ids);
}

// Every Claude config dir: each Claude root (~/.claude by default) plus each <root>-<name>
// beside it that a CLAUDE_CONFIG_DIR points at (a second account's ~/.claude-work). Their
// sessions/ dirs are separate even when projects/ is shared.
export function claudeRoots() {
  return ROOTS.claude.flatMap((root) => [root, ...siblingsOf(root)]);
}

function siblingsOf(root) {
  const parent = dirname(root);
  const name = basename(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let names;

  try {
    names = readdirSync(parent);
  } catch {
    names = [];
  }

  return names
    .filter((n) => new RegExp(`^${name}-[\\w.-]+$`).test(n))
    .map((n) => join(parent, n))
    .filter((dir) => existsSync(join(dir, 'sessions')) || existsSync(join(dir, 'projects')));
}

// A Claude pid's live pointer and the config dir that holds it. Pids are unique, so the first
// sessions/<pid>.json found is the one.
function claudeLiveOf(pid) {
  for (const root of claudeRoots()) {
    const live = readJson(join(root, 'sessions', `${pid}.json`));

    if (live) {
      return { root, live };
    }
  }

  return null;
}

// The session a terminal runs now: Codex and Antigravity resolve from their foreground process;
// Claude reads <claude root>/sessions/<pid>.json (or its parked job), falling back to the Follow
// companion's terminal pointer only when no other agent owns the foreground.
export function sessionOf(address, detail = null) {
  const got = detail ?? hcGet(address);
  const foreground = got?.foreground ?? null;
  const pid = foreground?.pid ?? null;
  const prog = programOf(foreground, got);

  if (prog === 'codex') {
    const id = codexThreadOf(foreground);

    return id ? { id, cwd: foreground?.cwd ?? got?.cwd ?? '', name: '', program: 'codex' } : null;
  }

  if (prog === 'antigravity') {
    const id = antigravityConversationOf(foreground);

    if (!id) {
      return null;
    }

    const meta = antigravityMeta(id);
    const liveMsg = got?.status?.state === 'working' ? got?.status?.msg : '';
    const name = meta?.title || liveMsg || '';
    const cwd = foreground?.cwd || got?.cwd || meta?.cwd || '';

    return { id, cwd, name, program: 'antigravity' };
  }

  const found = pid ? claudeLiveOf(pid) : null;
  const live = found?.live ?? null;

  // A claude that attached to a job the Claude daemon hosts (a /resume of a background session)
  // parks its own session; the job's is the one on screen.
  const job = live?.parkedJobId
    ? readJson(join(found.root, 'jobs', live.parkedJobId, 'state.json'))
    : null;
  const shown = job?.sessionId ? job : live;

  if (shown?.sessionId) {
    return {
      id: shown.sessionId,
      cwd: shown.cwd ?? '',
      name: shown.name ?? '',
      program: 'claude',
    };
  }

  // Never attribute a stale Claude pointer to a terminal whose agent report names another app.
  const reportedApp = got?.status?.app ?? got?.agent ?? '';

  if (reportedApp && reportedApp !== 'claude-code' && reportedApp !== 'claude') {
    return null;
  }

  const noted = readJson(join(HOME, '.cache', 'vim-bar', `terminal-${address}.json`));
  const id = noted?.stateFile?.match(/([0-9a-f-]{36})\.json$/)?.[1];

  return id ? { id, cwd: noted.root ?? '', name: '', program: 'claude' } : null;
}

// Every Codex rollout file, newest directory first: sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl in
// each Codex home.
export function codexRollouts() {
  const out = [];

  const walk = (dir, depth) => {
    let names;

    try {
      names = readdirSync(dir).sort().reverse();
    } catch {
      return;
    }

    for (const name of names) {
      const path = join(dir, name);

      if (depth < 3 && /^\d+$/.test(name)) {
        walk(path, depth + 1);
      } else if (name.startsWith('rollout-') && name.endsWith('.jsonl')) {
        out.push(path);
      }
    }
  };

  for (const home of CODEX_HOMES) {
    walk(join(home, 'sessions'), 0);
  }

  return out;
}

// A Codex thread's rollout file: the thread table knows it; a thread the table has not seen
// yet is found by its id in the file name.
export function rolloutOf(threadId) {
  const sql = `select rollout_path from threads where id = '${threadId.replace(/'/g, "''")}'`;

  for (const home of CODEX_HOMES) {
    const path = sqliteJson(join(home, 'state_5.sqlite'), sql)?.[0]?.rollout_path ?? null;

    if (path && existsSync(path)) {
      return path;
    }
  }

  return codexRollouts().find((p) => p.endsWith(`-${threadId}.jsonl`)) ?? null;
}

export function antigravityTranscriptOf(conversationId) {
  for (const root of ANTIGRAVITY_ROOTS) {
    const path = join(
      root,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );

    if (existsSync(path)) {
      return path;
    }
  }

  return null;
}

// Subagent transcripts belonging to a root Antigravity conversation, in creation/summary order.
export function antigravitySubagents(conversationId) {
  const safeId = String(conversationId ?? '').replace(/'/g, "''");

  if (!safeId) {
    return [];
  }

  const sql =
    `select conversation_id from conversation_summaries ` +
    `where parent_conversation_id = '${safeId}'`;
  const seen = new Set();
  const paths = [];

  for (const root of ANTIGRAVITY_ROOTS) {
    const db = join(root, 'conversation_summaries.db');

    if (!existsSync(db)) {
      continue;
    }

    for (const row of sqliteJson(db, sql) ?? []) {
      const subId = row?.conversation_id;

      if (!subId || seen.has(subId)) {
        continue;
      }

      const path = antigravityTranscriptOf(subId);

      if (path) {
        seen.add(subId);
        paths.push({ id: subId, path });
      }
    }
  }

  return paths;
}

// Root Antigravity transcripts across CLI and desktop homes, excluding known subagent brains.
export function antigravityTranscripts() {
  const subIds = new Set();
  const sql =
    "select conversation_id from conversation_summaries where coalesce(parent_conversation_id, '') != ''";

  for (const root of ANTIGRAVITY_ROOTS) {
    const db = join(root, 'conversation_summaries.db');

    if (!existsSync(db)) {
      continue;
    }

    for (const row of sqliteJson(db, sql) ?? []) {
      if (row?.conversation_id) {
        subIds.add(row.conversation_id);
      }
    }
  }

  const found = [];

  for (const root of ANTIGRAVITY_ROOTS) {
    const brain = join(root, 'brain');
    let ids;

    try {
      ids = readdirSync(brain);
    } catch {
      continue;
    }

    for (const id of ids) {
      if (!UUID.test(id) || subIds.has(id)) {
        continue;
      }

      const path = join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');

      if (existsSync(path)) {
        found.push(path);
      }
    }
  }

  return found;
}

// Where a session's transcript is. Claude files one under its starting folder with every
// other character a dash; a session resumed elsewhere can live under another folder, so look
// there last. Codex names its rollout after the thread; Antigravity keeps brain/<id>/.../transcript.jsonl.
export function transcriptOf(session) {
  if (session.program === 'codex') {
    return rolloutOf(session.id);
  }

  if (session.program === 'antigravity') {
    return antigravityTranscriptOf(session.id);
  }

  const slug = session.cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const projectDirs = claudeRoots().map((root) => join(root, 'projects'));

  for (const projects of projectDirs) {
    const guess = join(projects, slug, `${session.id}.jsonl`);

    if (existsSync(guess)) {
      return guess;
    }
  }

  for (const projects of projectDirs) {
    let dirs;

    try {
      dirs = readdirSync(projects);
    } catch {
      continue;
    }

    for (const dir of dirs) {
      const path = join(projects, dir, `${session.id}.jsonl`);

      if (existsSync(path)) {
        return path;
      }
    }
  }

  return null;
}

export function mtimeOf(path) {
  try {
    return Math.round(statSync(path).mtimeMs);
  } catch {
    return 0;
  }
}

// Reads a transcript from `offset` to its last whole line.
export function readTail(path, offset, size) {
  const fd = openSync(path, 'r');
  const length = size - offset;
  const buffer = Buffer.alloc(length);

  readSync(fd, buffer, 0, length, offset);
  closeSync(fd);

  const end = buffer.lastIndexOf(0x0a) + 1;

  return { text: buffer.subarray(0, end).toString('utf8'), next: offset + end };
}
