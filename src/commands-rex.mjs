// herd's commands on the Rex backend (`herd --backend rex …`). Same wording and safety rules as
// on Herdr; the facts and effects come from backends/rex.mjs. An op missing from the table
// refuses from the capability table there (not supported, or not yet built).
import { join } from 'node:path';
import { primeSessions as defaultPrimeSessions } from './transcripts/transcript.mjs';
import { BackendDown, EXIT, Refusal, Unsupported } from './backend.mjs';
import * as rex from './backends/rex.mjs';
import { newCommand, newOnRex } from './new.mjs';
import { oneLine, placeOf } from './print.mjs';
import { rexSend } from './send-rex.mjs';
import { resendCommand, sendsCommand } from './sends.mjs';
import { SNAPSHOT_DIR, matches, restoreCommand, shownQuote, snapshotCommand } from './snapshot.mjs';

// Rex's own snapshots stay apart, so a Herdr restore never picks one up and pruning never
// evicts Herdr's. Restore on any backend reads Herdr's unless --from names a file.
const REX_SNAPSHOTS = join(SNAPSHOT_DIR, 'rex');

const STATUS_ORDER = ['blocked', 'error', 'working', 'done', 'idle'];

const STATUS_WORD = {
  blocked: 'needs you',
  error: 'error',
  working: 'working',
  done: 'done',
  idle: 'idle',
};

// Resting states that `herd close` may close without `--working`.
const SAFE_CLOSE_STATES = new Set(['idle', 'done']);

// Rev 31 `client.list`: missing/unknown `connection_state` means connected.
const DISCONNECTED_STATES = new Set(['disconnected', 'closed', 'offline']);

const PERMANENT_REX_FOCUS_WHY = "Rex can't say which tab its app shows";

const rowDeps = (shared) => ({
  rowsOf: shared.rowsOf,
  sessionOf: shared.sessionOf,
  transcriptOf: shared.transcriptOf,
  mtimeOf: shared.mtimeOf,
  primeSessions: shared.primeSessions ?? defaultPrimeSessions,
});

const why = (e) => e.stderr?.toString().trim() || e.message;

const statusRank = (status) => {
  const i = STATUS_ORDER.indexOf(status);

  return i < 0 ? STATUS_ORDER.length : i;
};

function expandInUseIds(inUse) {
  const expanded = new Set();

  for (const id of inUse?.ids ?? []) {
    if (!id) {
      continue;
    }

    expanded.add(id);

    if (typeof id === 'string' && id.toLowerCase().startsWith('rex:block:')) {
      const rawBlock = id.slice(4);

      expanded.add(rawBlock);
      expanded.add(rawBlock.toLowerCase());
      expanded.add(`rex:${rex.uuidOf(rawBlock)}`);
    } else if (typeof id === 'string' && id.toLowerCase().startsWith('rex:')) {
      const normalized = rex.normalizeRexAddress(id);

      if (normalized) {
        expanded.add(normalized);
      }
    }
  }

  return expanded;
}

function inUseOnRex(inUse) {
  if (inUse?.paneBackend) {
    return inUse.paneBackend === 'rex';
  }

  return (inUse?.ids ?? []).some(
    (id) =>
      typeof id === 'string' &&
      (id.toLowerCase().startsWith('rex:') || id.toLowerCase().startsWith('block:'))
  );
}

function isInUse(terminal, sessionId, inUseIds) {
  if (!inUseIds.size) {
    return false;
  }

  const candidates = [
    terminal.terminal,
    terminal.pane,
    String(terminal.pane ?? '').toLowerCase(),
    terminal.pane ? `rex:${rex.uuidOf(terminal.pane)}` : null,
    sessionId,
  ].filter(Boolean);

  return candidates.some((c) => inUseIds.has(c));
}

function readCachedRows(shared) {
  if (typeof shared.readCache !== 'function') {
    return null;
  }

  const hit = shared.readCache('rex');

  if (Array.isArray(hit)) {
    return hit;
  }

  return Array.isArray(hit?.rows) ? hit.rows : null;
}

function writeCachedRows(shared, rows) {
  if (typeof shared.writeCache === 'function') {
    shared.writeCache(rows, 'rex');
  }
}

function invalidateCachedRows(shared) {
  if (typeof shared.invalidateCache === 'function') {
    shared.invalidateCache('rex');
  }
}

/** What snapshot and restore read and do on Rex; reuses one batched `procargs.py` pass. */
export function rexSnapshotIo(
  shared,
  io = rex.REX_IO,
  { restoring = false, prefetched = null } = {}
) {
  let current = prefetched;
  const argvCache = new Map();
  const deps = rowDeps(shared);

  return {
    backend: 'rex',
    window: () => {
      current = current ?? rex.rexWindow(io);

      return current;
    },
    rows: (window) => {
      const rows = rex.rexRows(window, deps, io, {
        readClaudeArgv: !restoring,
        argvCache,
      });
      const unknown = rows.filter((r) => shared.isAgent(r) && !r.session);

      // An agent whose session can't be read might be one restore is about to open again.
      if (restoring && unknown.length) {
        throw new Refusal(
          `herd: ${unknown.map((r) => r.address).join(', ')} in rex run an agent whose session ` +
            "can't be read; nothing was done",
          1
        );
      }

      // Avoid printing `· null` in snapshot text summaries when status wasn't reported.
      return rows.map((r) => ({ ...r, status: r.status ?? 'unknown' }));
    },
    isAgent: shared.isAgent,
    isExited: shared.isExited,
    // A resume keeps the launch flags only from the exact argv; without it the entry is left out.
    detailOf: (address) => {
      const found = rex.resolve(address, current);
      const pid = found.terminal.process?.pid;
      const preloadedArgv = pid && argvCache.has(pid) ? argvCache.get(pid) : undefined;
      const detail = rex.detailOf(found, io, { preloadedArgv, readArgv: true });

      if (!detail.exactArgv) {
        throw new Error("its process's argv can't be read, so its launch flags are unknown");
      }

      return { detail, session: shared.sessionOf(address, detail) };
    },
    target: rex.restoreTarget({ matches, shellQuote: shownQuote }, io),
    liveElsewhere: shared.liveElsewhere,
    now: () => Date.now(),
  };
}

/** Every row in the Rex window, with its last turn's time (sync). */
export function rexListRows(shared, io = rex.REX_IO) {
  return shared.withLastTurn(rex.rexRows(rex.rexWindow(io), rowDeps(shared), io));
}

/** Concurrent row listing for `herd --backend rex ls`. */
export async function rexListRowsAsync(shared, io = rex.REX_IO) {
  const window = await rex.rexWindowAsync(io);

  return shared.withLastTurn(rex.rexRows(window, rowDeps(shared), io));
}

function rexSummary(rows) {
  const n = rows.length;
  const head = `${n} session${n === 1 ? '' : 's'} in rex`;

  if (!n) {
    return `${head}: none.`;
  }

  const parts = STATUS_ORDER.map((s) => [
    rows.filter((r) => r.status === s).length,
    STATUS_WORD[s],
  ]).filter(([count]) => count > 0);
  const unknown = rows.filter((r) => !r.status || !STATUS_WORD[r.status]).length;

  if (unknown > 0) {
    parts.push([unknown, 'status unknown']);
  }

  return `${head}: ${parts.map(([count, word]) => `${count} ${word}`).join(', ')}.`;
}

function labelOf(row) {
  const extra = row.label && row.label !== row.tab && row.label !== 'shell';

  return extra ? `${placeOf(row)} (${oneLine(row.label)})` : placeOf(row);
}

function programLabelOf(row) {
  if (row.program) {
    return row.program;
  }

  if (row.app === 'claude-code') {
    return 'claude';
  }

  return row.app ?? row.foreground ?? '?';
}

function statusLabelOf(row) {
  if (row.unreadable) {
    return 'process unreadable';
  }

  if (row.status && STATUS_WORD[row.status]) {
    return row.status === 'blocked' && row.statusKind
      ? `needs you (${row.statusKind})`
      : STATUS_WORD[row.status];
  }

  return 'status unknown';
}

function rexLine(row, now, ago) {
  const what = row.unreadable ? 'process unreadable' : programLabelOf(row);
  const status = row.unreadable ? 'status unknown' : statusLabelOf(row);
  const exited =
    !row.foreground && row.exited !== null && row.exited !== undefined
      ? `exit ${row.exited.exit_code ?? '?'}`
      : '';
  const age = ago(row.at, now);
  const tail = [what, status, exited, age].filter(Boolean).join(' · ');

  return `${row.address}  ${labelOf(row)}  ${tail}`;
}

async function rexList(argv, shared, io) {
  const f = shared.flags(argv);

  if (f.has('--old')) {
    return f.has('--json') ? '[]' : 'no old tabs on rex (lineage hooks cover Herdr tabs only)';
  }

  const now = Date.now();
  let all = f.has('--fresh') ? null : readCachedRows(shared);

  if (!all) {
    all = await rexListRowsAsync(shared, io);
    writeCachedRows(shared, all);
  }

  const shown = all.filter((r) => f.has('--all') || shared.isAgent(r) || r.unreadable);
  const rows = [...shown].sort(
    (a, b) => statusRank(a.status) - statusRank(b.status) || b.at - a.at
  );

  if (f.has('--json')) {
    return JSON.stringify(rows, null, 2);
  }

  const lines = [rexSummary(rows), ...rows.map((r) => rexLine(r, now, shared.ago))];
  const note =
    typeof shared.otherLiveClaudeNote === 'function'
      ? shared.otherLiveClaudeNote(all, 'rex')
      : null;

  if (note) {
    lines.push(note);
  }

  return lines.join('\n');
}

// The agent session a Rex address runs, read off its foreground process without scanning other
// blocks. Never binds local PID session files when the Rex server is remote.
function sessionFor(shared, io) {
  return (address) => {
    const found = rex.rexFindBlock(io, address, { withProcess: true, withStatus: false });
    const fg = found.terminal.process;

    if (!fg?.pid || !rex.rexServerLocal(io)) {
      return null;
    }

    const detail = rex.detailOf(found, io, { readArgv: !rex.isClaudeProcess(fg) });

    return shared.sessionOf(found.terminal.terminal, detail);
  };
}

function parseReadArgs(argv) {
  let jsonOut = false;
  let linesFlag = null;
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--json') {
      jsonOut = true;
    } else if (arg === '--lines') {
      if (argv[i + 1] === undefined) {
        throw new Refusal('usage: herd read <t> [lines | --lines N] [--json]', 2);
      }

      linesFlag = argv[++i];
    } else if (arg.startsWith('--lines=')) {
      linesFlag = arg.slice(8);
    } else if (arg.startsWith('--')) {
      throw new Refusal(`herd read: unknown option ${arg}`, 2);
    } else {
      positional.push(arg);
    }
  }

  const [address, linesPos] = positional;
  const rawLines = linesFlag ?? linesPos ?? '40';

  if (!/^\d+$/.test(String(rawLines))) {
    throw new Refusal('usage: herd read <t> [lines | --lines N] [--json]', 2);
  }

  return { address, count: Number(rawLines), jsonOut };
}

function rexRead(argv, io) {
  const { address, count, jsonOut } = parseReadArgs(argv);

  if (!address) {
    return 'usage: herd read <t> [lines | --lines N] [--json]';
  }

  const found = rex.rexFindBlock(io, address, { withProcess: false, withStatus: false });
  const trimmed = io.capture(found.session, found.block).replace(/\s+$/, '');
  const allLines = trimmed ? trimmed.split('\n') : [];
  // count === 0 returns the full trimmed capture (`--lines 0` requests visible screen content).
  const sliced = count === 0 ? allLines : allLines.slice(-count);
  const text = sliced.join('\n');

  if (jsonOut) {
    return JSON.stringify(
      { backend: 'rex', address: found.terminal.terminal, text, lines: sliced.length },
      null,
      2
    );
  }

  return text;
}

/** Build the structured `herd get <t> --json` record for a resolved Rex block. */
export function buildGetRecord(found, io = rex.REX_IO) {
  const t = found.terminal;
  const local = t.process?.pid ? rex.rexServerLocal(io) : false;
  const detail = rex.detailOf(found, io, { readArgv: local });
  const sd = t.statusDetail;
  const statusKnown = !t.statusUnknown;
  const status =
    statusKnown || sd?.app
      ? {
          state: t.status,
          kind: sd?.kind ?? null,
          app: sd?.app ?? t.app ?? null,
          title: sd?.title ?? null,
          msg: sd?.msg ?? null,
        }
      : null;
  const state = !t.process?.pid && t.exited !== null ? 'finished' : 'live';

  return {
    backend: 'rex',
    address: t.terminal,
    state,
    foreground: detail.foreground
      ? {
          pid: detail.foreground.pid,
          argv: detail.foreground.argv,
          cwd: detail.foreground.cwd || null,
        }
      : null,
    status,
    statusKnown,
    space: found.space.name || null,
    tab: found.tab.name || null,
    records: {},
  };
}

function rexGet(argv, io) {
  const jsonOut = argv.includes('--json');
  const address = argv.find((a) => !a.startsWith('--'));

  if (!address) {
    throw new Refusal('usage: herd get <t> [--json]', 2);
  }

  let found;

  try {
    found = rex.rexFindBlock(io, address, { withProcess: true, withStatus: true });
  } catch (e) {
    if (e?.notFound) {
      process.exitCode = 1;
      process.stderr.write(`not found: ${address}\n`);

      return jsonOut
        ? JSON.stringify({ error: 'not_found', backend: 'rex', address }, null, 2)
        : `not found: ${address}`;
    }

    throw e;
  }

  const record = buildGetRecord(found, io);

  if (jsonOut) {
    return JSON.stringify(record, null, 2);
  }

  const where = placeOf({ space: record.space ?? '?', tab: record.tab ?? '?' });
  const stateWord = record.status?.state
    ? (STATUS_WORD[record.status.state] ?? record.status.state)
    : 'status unknown';
  const fg = record.foreground?.argv?.[0]
    ? `${record.foreground.argv[0]} (${record.foreground.pid})`
    : 'no foreground';

  return `${record.address}  ${where}  ${record.state} · ${stateWord} · ${fg}`;
}

function rexKeys(argv, io) {
  const [address, ...rawKeys] = argv;

  if (!address || !rawKeys.length) {
    throw new Refusal('usage: herd keys <t> <key...>', 2);
  }

  const found = rex.rexFindBlock(io, address, { withProcess: false, withStatus: false });
  const keys = rawKeys.map((k) => rex.normalizeKey(k, 'rex'));
  const sendFn = io.sendKey ?? io.key;

  sendFn(found.session, found.block, keys);

  return `sent ${keys.length} key${keys.length === 1 ? '' : 's'} to ${found.terminal.terminal}`;
}

function parseTypeArgs(argv) {
  let paste = false;
  let i = 0;

  while (i < argv.length && argv[i] === '--paste') {
    paste = true;
    i++;
  }

  const address = argv[i];

  i++;

  while (i < argv.length && argv[i] === '--paste') {
    paste = true;
    i++;
  }

  let words;

  if (argv[i] === '--') {
    words = argv.slice(i + 1);
  } else {
    words = argv.slice(i);

    if (words.length > 1 && words.at(-1) === '--paste') {
      paste = true;
      words = words.slice(0, -1);
    }
  }

  return { address, paste, text: words.join(' ') };
}

/** Raw, unwrapped, unlogged typing (`block.method write`, or `block.event paste` with `--paste`). */
function rexType(argv, io) {
  const { address, paste, text } = parseTypeArgs(argv);

  if (!address || text.length === 0) {
    throw new Refusal('usage: herd type <t> [--paste] <text>', 2);
  }

  const found = rex.rexFindBlock(io, address, { withProcess: false, withStatus: false });

  if (paste) {
    io.paste(found.session, found.block, text);
  } else {
    io.write(found.session, found.block, text);
  }

  return `${paste ? 'pasted' : 'typed'} ${text.length} char${text.length === 1 ? '' : 's'} to ${found.terminal.terminal}`;
}

function sessionsForInUse(window, shared, io) {
  const byBlock = new Map();
  const terminals = (window.spaces ?? []).flatMap((s) =>
    (s.tabs ?? []).flatMap((t) => t.terminals ?? [])
  );
  const agents = terminals.filter((t) => t.app && t.process?.pid);

  if (!agents.length || !rex.rexServerLocal(io)) {
    return byBlock;
  }

  for (const t of agents) {
    try {
      const detail = rex.detailOf({ terminal: t }, io, {
        readArgv: !rex.isClaudeProcess(t.process),
      });
      const session = shared.sessionOf(t.terminal, detail);

      if (session?.id) {
        byBlock.set(t.pane, session.id);
      }
    } catch {
      // Unresolvable session: pane id matching still runs.
    }
  }

  return byBlock;
}

/**
 * `herd close` on Rex: protects the sessions the protect hook names (failing closed if unreadable),
 * protects itself, dedupes repeated addresses, allows closing bare shells and known `idle`/`done`
 * agents without `--working`, and requires `--working` for `working`/`blocked`/`error`/unknown.
 */
async function rexClose(argv, shared, io) {
  const f = shared.flags(argv);

  if (!f.rest.length) {
    return 'usage: herd close <t…> [--working] [--dry]';
  }

  const inUse =
    typeof shared.protectedLookup === 'function' ? shared.protectedLookup() : { ok: true, ids: [] };

  if (!inUse.ok) {
    process.exitCode = 1;

    return `refused: cannot tell which sessions are in use (${inUse.why})`;
  }

  const window = await rex.rexWindowAsync(io);
  const inUseIds = expandInUseIds(inUse);
  const sessionsByBlock = inUseIds.size ? sessionsForInUse(window, shared, io) : new Map();

  if (inUseIds.size && inUseOnRex(inUse)) {
    const allTerminals = (window.spaces ?? []).flatMap((s) =>
      (s.tabs ?? []).flatMap((t) => t.terminals ?? [])
    );
    const located = allTerminals.some((t) => isInUse(t, sessionsByBlock.get(t.pane), inUseIds));

    if (!located) {
      process.exitCode = 1;

      return "refused: cannot find the in-use session's pane in this window";
    }
  }

  const self = io.self();
  const out = [];
  const steps = [];
  const seenBlocks = new Set();

  for (const address of new Set(f.rest)) {
    let found;

    try {
      found = rex.resolve(address, window);
    } catch (e) {
      out.push(`refused ${address}: ${e.message}`);
      continue;
    }

    if (seenBlocks.has(found.block)) {
      continue;
    }

    seenBlocks.add(found.block);

    const canonical = found.terminal.terminal;
    const label = `${canonical} ${placeOf({ space: found.space.name, tab: found.tab.name })}`;

    if (rex.isSelf(found.block, self)) {
      out.push(`refused ${canonical}: that's this session`);
      continue;
    }

    if (isInUse(found.terminal, sessionsByBlock.get(found.block), inUseIds)) {
      out.push(`refused ${canonical}: in use (protect hook); leave it open`);
      continue;
    }

    const canCloseQuietly =
      rex.isShell(found.terminal) || SAFE_CLOSE_STATES.has(found.terminal.status);

    if (!canCloseQuietly && !f.has('--working')) {
      const hint = `herd --backend rex close --working ${canonical}`;

      if (found.terminal.status && STATUS_WORD[found.terminal.status]) {
        out.push(
          `refused ${canonical}: ${STATUS_WORD[found.terminal.status]}; confirm the target, ` +
            `then ${hint}`
        );
      } else {
        const what = found.terminal.app ?? found.terminal.foreground ?? 'its program';

        out.push(
          `refused ${canonical}: Rex can't say whether ${what} is working; say its ` +
            `name back, then ${hint}`
        );
      }

      continue;
    }

    steps.push({ found, label });
  }

  let closedAny = false;

  for (const { found, label } of steps) {
    // block.close takes the window with it when it was the last block there.
    if (f.has('--dry')) {
      out.push(`would close: ${label}`);
      continue;
    }

    try {
      io.closeBlock(found.session, found.block);
      closedAny = true;
      out.push(`closed: ${label}`);
    } catch (e) {
      if (e instanceof BackendDown) {
        throw e;
      }

      process.exitCode = 1;
      out.push(`failed ${label}: ${why(e)}`);
    }
  }

  if (closedAny) {
    invalidateCachedRows(shared);
  }

  if (out.some((line) => line.startsWith('refused'))) {
    process.exitCode = process.exitCode || 1;
  }

  return out.join('\n') || 'nothing to do';
}

/**
 * `herd focus` on Rex: show the block's session in Rex.app and focus the block in it. Showing a
 * session is a client action, which needs Rex.app's Remote Control (off by default, and herd
 * never turns it on) and exactly one connected app; otherwise it refuses and changes nothing.
 */
function rexFocus(argv, io) {
  const [address] = argv;

  if (!address) {
    return 'usage: herd focus <t>';
  }

  const found = rex.rexFindBlock(io, address, { withProcess: false, withStatus: false });
  let clients;

  try {
    clients = io.apps() ?? [];
  } catch (e) {
    throw e instanceof BackendDown ? e : new BackendDown('rex', `client.list: ${why(e)}`);
  }

  const apps = clients.filter((c) => !DISCONNECTED_STATES.has(c?.connection_state));

  if (apps.length !== 1) {
    throw new Refusal(
      `herd focus: not supported on rex right now (${apps.length} Rex apps connected; herd ` +
        "can't tell which one you're looking at)",
      EXIT.unsupported
    );
  }

  try {
    io.showSession(apps[0].client_id, found.session);
  } catch (e) {
    if (e instanceof BackendDown) {
      throw e;
    }

    throw new Refusal(
      `herd focus: not supported on rex right now (Rex.app refused: ` +
        `${why(e)}; Remote Control is off by default and herd doesn't turn it on)`,
      EXIT.unsupported
    );
  }

  io.focusBlock(found.session, found.block);

  return `showing ${found.terminal.terminal}`;
}

/**
 * `herd tidy` on Rex: plan only (single `rexWindowAsync` read). Rex can't say which tab its app
 * shows, has no pins and no lineage, so every candidate is skipped for what can't be confirmed,
 * and `--apply` refuses. A clean plan run exits 0 unless the protect hook failed or usage was bad.
 */
async function rexTidy(argv, shared, io) {
  if (argv.includes('--apply') || argv.includes('--auto')) {
    throw new Unsupported('tidy --apply', 'rex', PERMANENT_REX_FOCUS_WHY);
  }

  const prefetched = await rex.rexWindowAsync(io);
  const rawInUse =
    typeof shared.protectedLookup === 'function' ? shared.protectedLookup() : { ok: true, ids: [] };
  const inUse = rawInUse.ok ? { ok: true, ids: [...expandInUseIds(rawInUse)] } : rawInUse;
  const tidyIo = {
    backend: 'rex',
    window: () => prefetched,
    sessions: () => null,
    lineage: () => ({}),
    rows: (window) => shared.withLastTurn(rex.rexRows(window, rowDeps(shared), io)),
    detail: () => ({ labels: null }),
    heldWork: () => "can't read held work on rex",
    lastPrompt: (row, since) => shared.lastPromptOf(row.path, since),
    focus: () => ({ ok: false, why: PERMANENT_REX_FOCUS_WHY }),
    inUse: () => inUse,
    act: () => {
      throw new Error('tidy acts on nothing on rex');
    },
    self: () => rex.selfAddress(prefetched, io.self()),
    now: () => Date.now(),
  };
  const { text, failed } = shared.tidyReport(argv, tidyIo);
  const usageError = text.startsWith('usage:');
  const badArg = failed && (usageError || !inUse.ok);

  if (badArg) {
    process.exitCode = 1;
  }

  return text;
}

function rexResend(argv, shared, io) {
  const sendFn = (sendArgv) => rexSend(sendArgv, { io, liveElsewhere: shared.liveElsewhere });
  const options = {
    backend: 'rex',
    sendFn,
    rexProbe: rex.rexProbe,
    rexIo: io,
    liveElsewhere: shared.liveElsewhere,
  };

  if (typeof shared.resend === 'function') {
    return shared.resend(argv, options);
  }

  return resendCommand(argv, shared.run, options);
}

export function rexCommands(shared, io = rex.REX_IO) {
  return {
    ls: (argv) => rexList(argv, shared, io),
    last: (argv) => shared.last(argv, sessionFor(shared, io)),
    deep: (argv) => shared.deep(argv, sessionFor(shared, io)),
    read: (argv) => rexRead(argv, io),
    get: (argv) => rexGet(argv, io),
    keys: (argv) => rexKeys(argv, io),
    type: (argv) => rexType(argv, io),
    send: async (argv) => {
      const out = await rexSend(argv, { io, liveElsewhere: shared.liveElsewhere });

      invalidateCachedRows(shared);

      return out;
    },
    resend: async (argv) => {
      const out = await rexResend(argv, shared, io);

      invalidateCachedRows(shared);

      return out;
    },
    close: (argv) => rexClose(argv, shared, io),
    focus: (argv) => rexFocus(argv, io),
    tidy: (argv) => rexTidy(argv, shared, io),
    snapshot: async (argv) => {
      const prefetched = await rex.rexWindowAsync(io);

      return snapshotCommand(argv, {
        ...rexSnapshotIo(shared, io, { prefetched }),
        dir: REX_SNAPSHOTS,
      });
    },
    restore: async (argv) => {
      const prefetched = await rex.rexWindowAsync(io);
      const out = restoreCommand(argv, rexSnapshotIo(shared, io, { restoring: true, prefetched }));

      if (argv.includes('--apply')) {
        invalidateCachedRows(shared);
      }

      return out;
    },
    new: async (argv) => {
      const out = await newCommand(
        argv,
        (spec) =>
          newOnRex(spec, {
            sessions: () => rex.rexSessions(io),
            findBlock: (addr) =>
              rex.rexFindBlock(io, addr, { withProcess: false, withStatus: false }),
            open: (what, sessions) => rex.open(what, sessions, io),
            disambiguate: (blockId) => {
              try {
                return rex.disambiguateBlockAddress(blockId, rex.rexBlockIds(io));
              } catch {
                // Fall back to unambiguous full UUID if a post-create view read fails.
                return `rex:${rex.uuidOf(blockId)}`;
              }
            },
            get: (addr) =>
              buildGetRecord(
                rex.rexFindBlock(io, addr, { withProcess: true, withStatus: true }),
                io
              ),
            screen: (addr) => {
              const found = rex.rexFindBlock(io, addr, { withProcess: false, withStatus: false });

              return io.capture(found.session, found.block);
            },
          }),
        undefined,
        { backend: 'rex' }
      );

      invalidateCachedRows(shared);

      return out;
    },
    search: shared.search,
    t3: shared.t3,
    recent: shared.recent,
    // The send log verifies each record on the backend it was sent through.
    sends: (argv) => sendsCommand(argv, shared.run),
  };
}
