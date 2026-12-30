// herd snapshot / herd restore: survive a Mac restart. Herdr.app brings its spaces and tabs back
// after a reboot, but each terminal returns as a plain shell: no agent, nothing resumed. A
// snapshot records every Claude, Codex and Antigravity session in the window with the argv
// that resumes it; restore reopens each one as a new tab through `herdr-app do tab.new` (dry run
// by default, printing the exact commands), skipping any session already live in the window.
//
// Pure planning over plain data, plus the two commands with their I/O passed in by commands.mjs.
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { oneLine, placeOf, printable } from './print.mjs';

const STATE_DIR = process.env.HERD_STATE_DIR ?? join(homedir(), '.local/state/herd');

export const SNAPSHOT_DIR = join(STATE_DIR, 'snapshots');

// Older snapshots past this many are pruned on each write.
const KEEP = 30;

const AGENT_BINS = new Set(['claude', 'codex', 'agy', 'antigravity']);

// herd's program names to the binary that resumes them.
const BIN = { claude: 'claude', codex: 'codex', antigravity: 'agy', agy: 'agy' };

// The launch flags a resume keeps, by arity; anything else (a first prompt, an old resume
// target, a session id, --worktree, --remote and the like) is left behind. An allowlist, since
// a flag kept by mistake can resend a prompt or start work over.
const KEEP_FLAGS = {
  claude: {
    value: new Set([
      '--model',
      '--effort',
      '--permission-mode',
      '--name',
      '-n',
      '--append-system-prompt',
      '--append-system-prompt-file',
      '--system-prompt',
      '--system-prompt-file',
      '--add-dir',
      '--settings',
      '--setting-sources',
      '--mcp-config',
      '--agent',
      '--fallback-model',
      '--plugin-dir',
      '--allowedTools',
      '--allowed-tools',
      '--disallowedTools',
      '--disallowed-tools',
      '--remote-control-session-name-prefix',
    ]),
    bare: new Set([
      '--dangerously-skip-permissions',
      '--allow-dangerously-skip-permissions',
      '--verbose',
      '--ide',
      '--chrome',
      '--no-chrome',
      '--strict-mcp-config',
    ]),
    // Its value is optional: taken only when it looks like a name, not a prompt.
    optional: new Set(['--remote-control']),
  },
  codex: {
    value: new Set([
      '-m',
      '--model',
      '-c',
      '--config',
      '-p',
      '--profile',
      '-s',
      '--sandbox',
      '-a',
      '--ask-for-approval',
      '--enable',
      '--disable',
      '--add-dir',
    ]),
    bare: new Set([
      '--dangerously-bypass-approvals-and-sandbox',
      '--full-auto',
      '--search',
      '--oss',
      '--no-alt-screen',
    ]),
    optional: new Set(),
  },
  agy: {
    value: new Set(['--model', '-m']),
    bare: new Set(['--dangerously-skip-permissions']),
    optional: new Set(),
  },
};

// Environment a session's agent needs to find it again: which account's config dir holds the
// transcript. Others in a launch's `env` prefix (successor markers, test knobs) stay behind.
const KEEP_ENV = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_REMOTE_MEMORY_DIR', 'CODEX_HOME']);

const isNameLike = (arg) => !arg.startsWith('-') && !/\n/.test(arg) && arg.length <= 100;

const agentAt = (argv) => (argv ?? []).findIndex((a) => AGENT_BINS.has(basename(String(a))));

/**
 * The flags an agent was launched with that a resume should keep (--model, permission mode,
 * --remote-control and the like), from its full argv (an `env … claude …` wrapper is fine).
 */
export function relaunchFlags(argv, program) {
  const bin = BIN[program] ?? program;
  const at = agentAt(argv);

  if (at < 0 || BIN[basename(String(argv[at]))] !== bin) {
    return [];
  }

  const keep = KEEP_FLAGS[bin];
  const rest = argv.slice(at + 1).map(String);
  const kept = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const next = rest[i + 1];

    if (!arg.startsWith('-')) {
      continue;
    }

    if (keep.bare.has(arg) || (arg.includes('=') && keep.value.has(arg.split('=')[0]))) {
      kept.push(arg);
      continue;
    }

    if (keep.value.has(arg) && next !== undefined) {
      kept.push(arg, next);
      i++;
      continue;
    }

    if (keep.optional.has(arg)) {
      const named = next !== undefined && isNameLike(next);

      kept.push(...(named ? [arg, next] : [arg]));
      i += named ? 1 : 0;
    }
  }

  return kept;
}

/**
 * `KEY=value` settings the resume needs: those in the launch's `env` prefix, then the config dir
 * the transcript actually lives under, when it isn't the default one.
 */
export function relaunchEnv(argv, program, transcript = null) {
  const at = agentAt(argv);
  const env = new Map();

  for (const arg of (argv ?? []).slice(0, Math.max(0, at)).map(String)) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/s.exec(arg);

    if (m && KEEP_ENV.has(m[1])) {
      env.set(m[1], m[2]);
    }
  }

  const root = transcriptRoot(program, transcript);

  if (root) {
    env.set(root.key, root.dir);
  }

  return [...env].map(([k, v]) => `${k}=${v}`);
}

// ~/.claude-example/projects/x/<id>.jsonl -> CLAUDE_CONFIG_DIR; ~/.codex-y/sessions/… ->
// CODEX_HOME. Null for the default dirs, which need nothing set.
function transcriptRoot(program, path) {
  const kinds = {
    claude: { key: 'CLAUDE_CONFIG_DIR', below: '/projects/', home: '.claude' },
    codex: { key: 'CODEX_HOME', below: '/sessions/', home: '.codex' },
  };
  const kind = kinds[BIN[program] ?? program];
  const at = path && kind ? path.indexOf(kind.below) : -1;

  if (at < 0) {
    return null;
  }

  const dir = path.slice(0, at);

  return dir === join(homedir(), kind.home) ? null : { key: kind.key, dir };
}

/** The argv that reopens `session` of `program` with the given launch flags. */
export function resumeArgvOf(program, session, flags = [], env = []) {
  const bin = BIN[program] ?? program;
  const argv = resumeOnly(bin, session, flags);

  return env.length ? ['env', ...env, ...argv] : argv;
}

function resumeOnly(bin, session, flags) {
  if (bin === 'codex') {
    return ['codex', 'resume', session, ...flags];
  }

  if (bin === 'agy') {
    return ['agy', ...flags, `--conversation=${session}`];
  }

  return [bin, ...flags, '--resume', session];
}

/**
 * One snapshot entry per agent session in the window, and the rows left out with why. `rows`
 * are herd's rows (rowsOf); `spaces` are `herdr-app ls` spaces; `detailOf(address)` gives hc's
 * record ({ argv, cwd, foreground }) and the resolved session ({ id, cwd }) or throws.
 */
export function snapshotOf(rows, spaces, detailOf, isExited = () => false) {
  const spaceOfTab = new Map();

  for (const space of spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      spaceOfTab.set(tab.id, space);
    }
  }

  const entries = [];
  const skipped = [];
  const seen = new Set();

  for (const row of rows) {
    const why = skipReason(row, isExited, seen);

    if (why) {
      skipped.push(skippedOf(row, why));
      continue;
    }

    let found;

    try {
      found = detailOf(row.address);
    } catch (e) {
      skipped.push(skippedOf(row, `unreadable (${e.message})`));
      continue;
    }

    const space = spaceOfTab.get(row.tabId) ?? null;
    const session = found?.session?.id ?? row.session;
    const launch = found?.detail?.foreground?.argv ?? found?.detail?.argv ?? [];
    const cwd = found?.session?.cwd || found?.detail?.foreground?.cwd || found?.detail?.cwd || '';
    const flags = relaunchFlags(launch, row.program);
    const env = relaunchEnv(found?.detail?.argv ?? launch, row.program, row.path);

    seen.add(session);

    entries.push({
      address: row.address,
      space: row.space,
      spaceId: space?.id ?? null,
      spaceFolder: space?.folder ?? null,
      tab: row.tab,
      program: row.program,
      session,
      cwd: cwd || space?.folder || '',
      status: row.status,
      at: row.at,
      argv: resumeArgvOf(row.program, session, flags, env),
    });
  }

  return { entries, skipped };
}

function skipReason(row, isExited, seen) {
  if (isExited(row)) {
    return 'agent exited to a shell';
  }

  if (row.superseded) {
    return 'replaced by a newer generation';
  }

  if (!row.session || !row.program) {
    return 'no session id';
  }

  if (!BIN[row.program]) {
    return `can't resume ${row.program}`;
  }

  if (seen.has(row.session)) {
    return 'same session as another tab';
  }

  return null;
}

const skippedOf = (row, why) => ({ address: row.address, space: row.space, tab: row.tab, why });

/** `'it''s'`-style quoting for a shell, bare when nothing needs it. */
export function shellQuote(arg) {
  const s = String(arg);

  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

// As the shell's $'…' escapes: a control character inside plain quotes would reach the terminal, and
// a newline in a tab name would read as another line of output.
const ESCAPED = /[\\']|\p{Cc}/gu;

/** `arg` quoted for a command that is shown: like shellQuote, but always on one line. */
export function shownQuote(arg) {
  if (!/\p{Cc}/u.test(arg)) {
    return shellQuote(arg);
  }

  const escaped = String(arg).replace(ESCAPED, (c) => {
    if (c === '\\' || c === "'") {
      return `\\${c}`;
    }

    const hex = c.codePointAt(0).toString(16).padStart(2, '0');

    return c === '\n' ? '\\n' : `\\${hex > '7f' ? 'u00' : 'x'}${hex}`;
  });

  return `$'${escaped}'`;
}

const commandLine = (argv) => argv.map(shownQuote).join(' ');

const tilde = (path) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);

/** The snapshot read out by space, each session with its plain-shell resume line. */
export function snapshotLines(snap, file) {
  const bySpace = new Map();

  for (const e of snap.entries) {
    bySpace.set(e.space, [...(bySpace.get(e.space) ?? []), e]);
  }

  const lines = [
    `${snap.entries.length} sessions in ${bySpace.size} spaces, ${snap.taken}`,
    `saved: ${tilde(file)}`,
  ];

  for (const [space, entries] of bySpace) {
    lines.push('', `${oneLine(space)}  (${tilde(entries[0].spaceFolder ?? '?')})`);

    for (const e of entries) {
      lines.push(
        `  ${oneLine(e.tab)} · ${e.program} ${e.session.slice(0, 8)} · ${e.status ?? 'status unknown'}`
      );
      lines.push(`    cd ${shownQuote(e.cwd)} && ${commandLine(e.argv)}`);
    }
  }

  if (snap.skipped.length) {
    lines.push('', `left out (${snap.skipped.length}):`);
    lines.push(...snap.skipped.map((s) => `  ${s.address} ${placeOf(s)}: ${s.why}`));
  }

  const herdCmd =
    snap.backend && snap.backend !== 'herdr' ? `herd --backend ${snap.backend}` : 'herd';

  // A bare restore reads the latest Herdr snapshot even when restoring into Rex.
  const from = snap.backend === 'rex' ? ` --from ${shownQuote(file)}` : '';
  const restore = `${herdCmd} restore${from}`;

  lines.push('', `after a restart: ${restore} (dry run), then ${restore} --apply`);

  return lines;
}

/**
 * What restore would do: one step per entry not live in the window, each a `space.new` (its
 * space is gone and the session starts in the space's folder), or a `tab.new` into the space
 * found by id, else by name, else one made earlier in this plan. `liveSessions`: session ids
 * running in the window now. `only`: session-id prefixes, addresses or tab-name words to keep.
 */
export function restorePlan(
  entries,
  spaces,
  liveSessions,
  { only = null, force = false, held = new Map() } = {}
) {
  const steps = [];
  const skipped = [];
  const made = new Set();
  const planned = new Set();

  for (const e of entries) {
    if (only && !only.some((o) => matches(e, o))) {
      continue;
    }

    if (planned.has(e.session)) {
      continue;
    }

    planned.add(e.session);

    if (liveSessions.has(e.session) && !force) {
      skipped.push({ entry: e, why: 'already live in the window' });
      continue;
    }

    if (held.has(e.session)) {
      skipped.push({ entry: e, why: held.get(e.session) });
      continue;
    }

    const space = spaceFor(e, spaces);
    const tab = { name: e.tab, folder: e.cwd, argv: e.argv, focus: false };

    if (space) {
      steps.push({ entry: e, command: 'tab.new', args: { ...tab, space: space.id } });
      continue;
    }

    const folder = e.spaceFolder || e.cwd;
    const first = !made.has(e.space);

    made.add(e.space);

    if (first && folder === e.cwd) {
      const args = { name: e.space, folder, tab: e.tab, argv: e.argv, focus: false };

      steps.push({ entry: e, command: 'space.new', args });
      continue;
    }

    if (first) {
      steps.push({
        entry: null,
        command: 'space.new',
        args: { name: e.space, folder, focus: false },
      });
    }

    // Its id is known only once the space exists; apply looks it up by name then.
    steps.push({
      entry: e,
      command: 'tab.new',
      args: { ...tab, space: `<id of ${e.space}>` },
      spaceName: e.space,
    });
  }

  return { steps, skipped };
}

// A session-id prefix of 6+ characters, the old address, or a space or tab name in full.
export function matches(entry, word) {
  const w = word.toLowerCase();

  return (
    (w.length >= 6 && entry.session.startsWith(w)) ||
    entry.address === word ||
    entry.space.toLowerCase() === w ||
    entry.tab.toLowerCase() === w
  );
}

function spaceFor(entry, spaces) {
  const byId = spaces.find((s) => s.id === entry.spaceId && s.name === entry.space);

  if (byId) {
    return byId;
  }

  const named = spaces.filter((s) => s.name === entry.space);

  return named.length === 1 ? named[0] : null;
}

/** A step as the plain herdr-app command a person could paste. */
export function stepCommand(step) {
  return `herdr-app do ${step.command} ${shellQuote(JSON.stringify(step.args))}`;
}

// ---- the commands; `io` comes from commands.mjs ----

const stamp = (ms) =>
  new Date(ms)
    .toISOString()
    .replace(/:/g, '-')
    .replace(/\.\d+Z$/, 'Z');

function writeSnapshot(snap, dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const file = join(dir, `${stamp(Date.parse(snap.taken))}.json`);
  const tmp = `${file}.${process.pid}.tmp`;

  writeFileSync(tmp, `${JSON.stringify(snap, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  writeFileSync(join(dir, 'latest.txt'), `${printable(snapshotLines(snap, file).join('\n'))}\n`, {
    mode: 0o600,
  });
  prune(dir);

  return file;
}

function snapshotFiles(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => /^\d{4}-.*\.json$/.test(f))
      .sort();
  } catch {
    return [];
  }
}

function prune(dir) {
  const files = snapshotFiles(dir);

  for (const f of files.slice(0, Math.max(0, files.length - KEEP))) {
    unlinkSync(join(dir, f));
  }
}

/** `herd snapshot [--json]`: record the window's agent sessions and read them out. */
export function snapshotCommand(argv, io) {
  const window = io.window();
  const rows = io.rows(window).filter(io.isAgent);
  const found = snapshotOf(rows, window.spaces, io.detailOf, io.isExited);
  const backend = io.backend ?? 'herdr';
  const snap = {
    taken: new Date(io.now()).toISOString(),
    backend,
    entries: found.entries.map((e) => ({ ...e, backend })),
    skipped: found.skipped,
  };
  const dir = io.dir ?? SNAPSHOT_DIR;
  const before = newestSnapshot(dir);

  // A snapshot taken right after a restart, before restoring, would hide the good one.
  if (!snap.entries.length) {
    process.exitCode = 1;

    return 'no agent sessions in the window; nothing saved (the last snapshot is kept)';
  }

  // Half the sessions gone at once is more likely a fresh restart than a cleanup.
  const shrunk = before && snap.entries.length < before.snap.entries.length / 2;

  if (shrunk && !argv.includes('--force')) {
    process.exitCode = 1;

    return (
      `${snap.entries.length} sessions now, ${before.snap.entries.length} in the last snapshot ` +
      `(${tilde(before.file)}); nothing saved. Restore first, or herd snapshot --force`
    );
  }

  const file = writeSnapshot(snap, dir);

  return argv.includes('--json')
    ? JSON.stringify({ file, ...snap }, null, 2)
    : snapshotLines(snap, file).join('\n');
}

function valueOf(argv, name) {
  const at = argv.indexOf(name);

  return at >= 0 ? argv[at + 1] : null;
}

// The newest snapshot that parses; a file cut short by a power loss falls back to the one before.
function newestSnapshot(dir) {
  for (const f of snapshotFiles(dir).reverse()) {
    try {
      return { file: join(dir, f), snap: JSON.parse(readFileSync(join(dir, f), 'utf8')) };
    } catch {
      // Try the one before.
    }
  }

  return null;
}

/** The argv recorded for `session` in the newest snapshot that holds it, or null. */
export function launchInSnapshots(session, dir) {
  for (const f of snapshotFiles(dir).reverse()) {
    try {
      const { entries } = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      const argv = entries.find((e) => e.session === session)?.argv;

      if (Array.isArray(argv)) {
        return argv;
      }
    } catch {
      // Try the one before.
    }
  }

  return null;
}

function loadSnapshot(argv, dir) {
  const from = valueOf(argv, '--from');

  if (from) {
    return { file: from, snap: JSON.parse(readFileSync(from, 'utf8')) };
  }

  const newest = newestSnapshot(dir);

  if (!newest) {
    throw new Error(`no snapshot in ${tilde(dir)}; run herd snapshot before a restart`);
  }

  return newest;
}

// Restore's journal: one line per session per step (pending, opened, verified, failed), so a
// second run can't start a session the first one already opened but nobody has seen live yet.
export const JOURNAL = join(STATE_DIR, 'restore-journal.jsonl');

// An opened session not yet seen live is held back this long before another restore may retry.
const JOURNAL_HOLD_MS = 10 * 60 * 1000;

// Stale restore lockfile limit when the lock body is unreadable or its PID cannot be checked.
const RESTORE_LOCK_STALE_MS = 10 * 60 * 1000;

function lockPidAlive(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readLockHolder(lockPath) {
  try {
    const data = JSON.parse(readFileSync(lockPath, 'utf8'));

    return Number.isInteger(data?.pid) && data.pid > 0 ? data : null;
  } catch {
    return null;
  }
}

function createLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });

  const fd = openSync(lockPath, 'wx', 0o600);

  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
  } finally {
    closeSync(fd);
  }
}

function acquireRestoreLock(lockPath, now = Date.now(), alive = lockPidAlive) {
  try {
    createLock(lockPath);

    return { ok: true };
  } catch (e) {
    if (e.code !== 'EEXIST') {
      throw e;
    }
  }

  const holder = readLockHolder(lockPath);
  let age = 0;

  try {
    age = now - statSync(lockPath).mtimeMs;
  } catch {
    // Removed concurrently; retry create below.
    age = Infinity;
  }

  const stale = age > RESTORE_LOCK_STALE_MS || (holder !== null && !alive(holder.pid));

  if (stale) {
    try {
      unlinkSync(lockPath);
    } catch {
      // Another process cleared it first.
    }

    try {
      createLock(lockPath);

      return { ok: true };
    } catch (e) {
      if (e.code !== 'EEXIST') {
        throw e;
      }
    }
  }

  const current = readLockHolder(lockPath);

  return { ok: false, pid: current?.pid ?? null };
}

function releaseRestoreLock(lockPath) {
  try {
    unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
}

// How long --apply waits for the sessions it opened to show up as live processes.
const VERIFY_MS = Number(process.env.HERD_RESTORE_VERIFY_MS ?? 15000);

function journalOf(path) {
  const last = new Map();
  let text = '';

  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return last;
  }

  for (const line of text.split('\n').filter(Boolean)) {
    try {
      const row = JSON.parse(line);

      last.set(row.session, row);
    } catch {
      // A line cut short by a crash says nothing.
    }
  }

  return last;
}

function journal(path, row) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, {
    mode: 0o600,
  });
}

/**
 * Sessions restore must leave alone whatever the window says: live in another process (a second
 * process on one session id is two writers), or opened by an earlier restore moments ago and not
 * yet seen live. Map session -> why.
 */
export function heldSessions(entries, { elsewhere, journaled, now, force }) {
  const held = new Map();

  for (const e of entries) {
    const pid = elsewhere.get(e.session);

    if (pid) {
      held.set(e.session, `already live in process ${pid}; close it before restoring`);
      continue;
    }

    const row = journaled.get(e.session);
    const age = row ? now - Date.parse(row.at) : Infinity;

    // A failed step may have timed out after the tab opened, so it's held like an opened one.
    if (
      !force &&
      row &&
      ['pending', 'opened', 'failed'].includes(row.state) &&
      age < JOURNAL_HOLD_MS
    ) {
      const mins = Math.max(1, Math.round(age / 60000));

      held.set(e.session, `opened ${mins} min ago by an earlier restore, not yet seen live`);
    }
  }

  return held;
}

/** Restoring into Herdr.app: tabs and spaces through `herdr-app do`. */
export const HERDR_TARGET = {
  name: 'herdr',
  plan: (entries, window, live, options) =>
    restorePlan(entries, window.spaces ?? [], live, options),
  command: stepCommand,
  note: (step) => (step.spaceName ? ' (space id filled in once space.new has run)' : ''),
  apply: applyHerdrStep,
};

/**
 * `herd restore [--apply] [--from <file>] [--force] [<session|address|tab words>…]`: reopen the
 * newest snapshot's sessions that aren't live, as new tabs behind the shown one. `io.target`
 * says where they open (Herdr by default; Rex with --backend rex).
 */
export function restoreCommand(argv, io) {
  const apply = argv.includes('--apply');
  const journalPath = io.journal ?? JOURNAL;
  const lockPath = io.lock ?? `${journalPath}.lock`;

  if (apply) {
    const acquired = acquireRestoreLock(lockPath, io.now(), io.pidAlive ?? lockPidAlive);

    if (!acquired.ok) {
      process.exitCode = 1;

      const who = acquired.pid ? ` (pid ${acquired.pid})` : '';

      return `herd restore --apply: another restore is already running${who}; nothing was done (lock: ${tilde(lockPath)})`;
    }
  }

  try {
    return runRestore(argv, io, { apply, journalPath });
  } finally {
    if (apply) {
      releaseRestoreLock(lockPath);
    }
  }
}

function runRestore(argv, io, { apply, journalPath }) {
  const target = io.target ?? HERDR_TARGET;
  const dir = io.dir ?? SNAPSHOT_DIR;
  const { file, snap } = loadSnapshot(argv, dir);
  const force = argv.includes('--force');
  const from = valueOf(argv, '--from');
  const words = argv.filter((a) => !a.startsWith('--') && a !== from);
  const window = io.window();
  const live = new Set(
    io
      .rows(window)
      .filter((r) => r.session && io.isAgent(r) && !io.isExited(r))
      .map((r) => r.session)
  );
  const elsewhere = io.liveElsewhere?.(snap.entries.map((e) => e.session)) ?? new Map();
  const held = heldSessions(snap.entries, {
    elsewhere,
    journaled: journalOf(journalPath),
    now: io.now(),
    force,
  });
  const plan = target.plan(snap.entries, window, live, {
    only: words.length ? words : null,
    force,
    held,
  });

  const picked = plan.steps.length + plan.skipped.length;

  if (words.length && !picked) {
    process.exitCode = 1;

    return `no session in ${tilde(file)} matches ${words.join(' ')} (session id, address, or a space or tab name in full)`;
  }

  const into = target.name === 'herdr' ? '' : ` into ${target.name}`;
  const head = `${apply ? 'restoring' : 'would restore'} ${plan.steps.filter((s) => s.entry).length} of ${snap.entries.length} sessions${into} from ${tilde(file)} (taken ${snap.taken})`;
  const lines = [head];

  lines.push(...skipLines(plan.skipped, words.length > 0));

  const made = new Map();
  const opened = [];

  for (const step of plan.steps) {
    const label = step.entry ? placeOf(step.entry) : `space ${oneLine(step.args.name)}`;

    if (!apply) {
      lines.push(`# ${label}${target.note(step)}`, target.command(step));
      continue;
    }

    const at = { snapshot: file, backend: target.name, session: step.entry?.session };

    if (step.entry) {
      journal(journalPath, { ...at, state: 'pending' });
    }

    const result = carryStep(step, label, made, io, target);

    if (step.entry) {
      journal(journalPath, { ...at, state: result.ok ? 'opened' : 'failed', where: result.where });
    }

    if (result.ok && step.entry) {
      opened.push({ entry: step.entry, at });
    }

    lines.push(result.line);
  }

  if (apply && opened.length) {
    lines.push(...verifyOpened(opened, io, journalPath, target.name));
  }

  if (!apply && plan.steps.length) {
    const backendArgs = target.name !== 'herdr' ? ['--backend', target.name] : [];
    const again = [
      'herd',
      ...backendArgs,
      'restore',
      '--apply',
      ...argv.filter((a) => a !== '--apply'),
    ];

    lines.push('', `run them: ${commandLine(again)}`);
  }

  return lines.join('\n');
}

function carryStep(step, label, made, io, target) {
  try {
    const where = target.apply(step, made, io);

    return { ok: true, where, line: `opened: ${label}${where ? ` in ${where}` : ''}` };
  } catch (e) {
    process.exitCode = 1;

    return { ok: false, line: `failed: ${label} (${e.stderr?.toString().trim() || e.message})` };
  }
}

// "Verified" reads the session id off a live process rather than assuming the tab started it.
// Only Claude records its process per session; the others are said to be unchecked.
function verifyOpened(opened, io, journalPath, targetName = 'herdr') {
  const claude = opened.filter((o) => o.entry.program === 'claude');
  const wait = io.verifyMs ?? VERIFY_MS;
  const until = Date.now() + wait;
  let seen = new Map();

  while (claude.length && io.liveElsewhere) {
    seen = io.liveElsewhere(claude.map((o) => o.entry.session));

    if (seen.size === claude.length || Date.now() >= until) {
      break;
    }

    sleepSync(500);
  }

  const lsCmd = targetName !== 'herdr' ? `herd --backend ${targetName} ls` : 'herd ls';

  return opened.map(({ entry, at }) => {
    const label = placeOf(entry);

    if (entry.program !== 'claude') {
      return `unchecked: ${label} (${entry.program} keeps no per-process session record)`;
    }

    const pid = seen.get(entry.session);

    if (!pid) {
      return `not seen live yet: ${label} (${Math.round(wait / 1000)} s); ${lsCmd} will show it once it starts`;
    }

    journal(journalPath, { ...at, state: 'verified', pid });

    return `verified: ${label} is session ${entry.session.slice(0, 8)} in process ${pid}`;
  });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Every skip when a selection was named; otherwise a count, since after a normal day every
// session is live and seventy lines would bury the point.
function skipLines(skipped, named) {
  const isLiveSkip = (s) =>
    s.why === 'already live in the window' || s.why === 'already live in rex';
  const live = skipped.filter(isLiveSkip);
  const other = skipped.filter((s) => !isLiveSkip(s));
  const each = (list) => list.map((s) => `skip ${placeOf(s.entry)}: ${s.why}`);

  if (named || live.length <= 5) {
    return each(skipped);
  }

  return [`skip ${live.length} sessions already live in the window`, ...each(other)];
}

// One Herdr step; returns the terminal it opened, if herdr-app said.
function applyHerdrStep(step, made, io) {
  const args = { ...step.args };

  if (step.spaceName) {
    args.space = made.get(step.spaceName) ?? newSpaceId(step.spaceName, io);
  }

  const out = io.act(step.command, args);

  if (step.command === 'space.new') {
    made.set(args.name, newSpaceId(args.name, io));
  }

  return out?.terminal ?? null;
}

function newSpaceId(name, io) {
  const named = (io.window().spaces ?? []).filter((s) => s.name === name);

  if (!named.length) {
    throw new Error(`space ${oneLine(name)} not found after creating it`);
  }

  return named[named.length - 1].id;
}
