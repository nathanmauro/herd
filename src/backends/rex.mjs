// The Rex backend: Rex sessions, windows and terminal blocks as herd's spaces, tabs and
// terminals, through the `rex` CLI (API rev 31). Uses documented surfaces: `rex api call`
// (session.list, session.view, block.method process/program_status/modes/write, block.event paste,
// block.close, session.focus_block, client.list, client.perform session.select) and the documented
// CLI commands (`rex new --json`, `rex window new --json`, `rex capture`, `rex send-key`,
// `rex whoami --json`). Every call passes `--autostart=false` (and `-S $HERD_REX_SERVER` when set)
// with caller pane context (`REX_BLOCK`, `REX_WINDOW`, `REX_SESSION`) stripped from the env.
//
// Agent status comes from OSC 7501 via `block.method program_status` (`{ records: [...] }`),
// filtered against the current foreground pid (`owner.pid`). Anything Rex cannot report (absent,
// unreadable, or unmapped program_status; which tab Rex.app shows; pins) stays unknown and fails
// closed, never defaulted to idle or false.
import { execFile, execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BackendDown, Refusal } from '../backend.mjs';
import { oneLine } from '../print.mjs';

export { normalizeKey } from '../keys.mjs';

const execFileAsync = promisify(execFile);

export const REX_APP_CLI =
  '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';

const USER_REX_APP_REL = 'Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';

/** Rex pane-context env vars stripped on outbound `rex` CLI calls and Herdr spawns. */
export const REX_ENV_STRIP = ['REX_BLOCK', 'REX_WINDOW', 'REX_SESSION'];

/** Herdr pane-context env vars stripped on Rex spawns so panes never carry both backends. */
export const HERDR_ENV_STRIP = [
  'HC_TERMINAL_ID',
  'HC_SCOPE',
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
];

const PROCARGS = fileURLToPath(new URL('./procargs.py', import.meta.url));

const TERMINAL = 'com.superlogical.terminal';

const AGENT_APPS = {
  claude: 'claude-code',
  codex: 'codex',
  agy: 'antigravity',
  antigravity: 'antigravity',
};

const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'nu', 'tcsh', 'ksh', 'login']);

const KNOWN_STATES = new Set(['idle', 'working', 'done', 'blocked', 'error']);

const UNREACHABLE_RE =
  /no Rex server is running|rex server is not running|connect: no such file|connection refused|autostart is disabled/i;

/** Refusal for a Rex target or session affirmatively reported as not found (exit 1). */
export class RexNotFound extends Refusal {
  constructor(message, code = 1) {
    super(message, code);
    this.notFound = true;
  }
}

function isExecutableFile(path) {
  if (!path) {
    return false;
  }

  try {
    if (!statSync(path).isFile()) {
      return false;
    }

    accessSync(path, constants.X_OK);

    return true;
  } catch {
    return false;
  }
}

/**
 * Env for outbound `rex` CLI calls: preserves caller env (PATH, HOME, replay harness vars) while
 * removing caller pane variables so an inherited `REX_BLOCK` can never redirect a command.
 */
export function rexEnv(baseEnv = process.env) {
  const out = { ...baseEnv };

  for (const key of REX_ENV_STRIP) {
    delete out[key];
  }

  return out;
}

/** Whether an executable `rex` binary is directly available on `env.PATH`. */
function rexOnPath(env = process.env) {
  for (const dir of (env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(dir, 'rex');

    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * The rex CLI executable: `HERD_REX_BIN`, else executable `rex` on `PATH`, else
 * `/Applications/Rex.app/.../rex`, else `~/Applications/Rex.app/.../rex`.
 * Never inspects stale `RexServer/Versions/Current`.
 */
export function rexBin(env = process.env) {
  if (env.HERD_REX_BIN) {
    return isExecutableFile(env.HERD_REX_BIN) ? env.HERD_REX_BIN : null;
  }

  const fromPath = rexOnPath(env);

  if (fromPath) {
    return fromPath;
  }

  if (isExecutableFile(REX_APP_CLI)) {
    return REX_APP_CLI;
  }

  const userAppCli = join(env.HOME ?? homedir(), USER_REX_APP_REL);

  return isExecutableFile(userAppCli) ? userAppCli : null;
}

/** Global `rex` CLI prefix: optional `-S $HERD_REX_SERVER` plus `--autostart=false`. */
export function rexCliArgs(args, env = process.env) {
  const server = env.HERD_REX_SERVER?.trim();

  return [...(server ? ['-S', server] : []), '--autostart=false', ...args];
}

const why = (e) => e.stderr?.toString().trim() || e.message;

function resolveBinOrThrow(env) {
  const bin = rexBin(env);

  if (bin) {
    return bin;
  }

  if (env.HERD_REX_BIN) {
    throw new BackendDown('rex', `HERD_REX_BIN is not an executable file: ${env.HERD_REX_BIN}`);
  }

  throw new BackendDown('rex', 'no rex CLI on PATH or in Rex.app');
}

function exitCodeOf(e) {
  if (typeof e?.status === 'number') {
    return e.status;
  }

  return typeof e?.code === 'number' ? e.code : null;
}

/** Map Rex CLI transport/exit errors to `BackendDown` (exit 5) or `RexNotFound` (exit 1). */
export function classifyRexError(e) {
  if (e instanceof Refusal) {
    return e;
  }

  const detail = why(e);
  const code = exitCodeOf(e);

  if (
    code === 4 ||
    e?.code === 'ENOENT' ||
    e?.code === 'ETIMEDOUT' ||
    e?.killed === true ||
    UNREACHABLE_RE.test(detail)
  ) {
    return new BackendDown('rex', detail);
  }

  if (code === 3) {
    return new RexNotFound(detail);
  }

  return e;
}

export function rex(args, timeout = 20000, env = process.env) {
  const bin = resolveBinOrThrow(env);

  try {
    return execFileSync(bin, rexCliArgs(args, env), {
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: rexEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    throw classifyRexError(e);
  }
}

export async function rexAsync(args, timeout = 20000, env = process.env) {
  const bin = resolveBinOrThrow(env);

  try {
    const { stdout } = await execFileAsync(bin, rexCliArgs(args, env), {
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: rexEnv(env),
    });

    return stdout;
  } catch (e) {
    throw classifyRexError(e);
  }
}

function parseRexJson(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new BackendDown('rex', `${label} returned unreadable JSON (${e.message})`);
  }
}

function rexJson(args, timeout, env = process.env) {
  return parseRexJson(rex(args, timeout, env), args.slice(0, 2).join(' '));
}

async function rexJsonAsync(args, timeout, env = process.env) {
  return parseRexJson(await rexAsync(args, timeout, env), args.slice(0, 2).join(' '));
}

// ---- keys & addresses ----

export const uuidOf = (id) =>
  String(id ?? '')
    .replace(/^block:/i, '')
    .toLowerCase();

/** Short canonical `rex:<prefix>` address for a raw Rex block id (`block:<uuid>` or `<uuid>`). */
export function blockAddress(blockId, len = 8) {
  if (!blockId) {
    return null;
  }

  return `rex:${uuidOf(blockId).slice(0, len)}`;
}

/**
 * Normalize a Rex address to lowercase `rex:<id>` (requiring 8 leading hex chars so all-hyphen
 * values like `rex:--------` are rejected). Accepts short/full `rex:<uuid-prefix>` and the protect
 * hook's `rex:block:<uuid>`. Returns `null` when malformed.
 */
export function normalizeRexAddress(addr) {
  const match = /^rex:(?:block:)?([0-9a-f]{8}(?:[0-9a-f-]{0,28})?)$/i.exec(String(addr ?? ''));

  return match ? `rex:${match[1].toLowerCase()}` : null;
}

/** Each block's address: `rex:` and the shortest prefix of its id, 8+ characters, that's unique. */
export function addressesFor(blockIds) {
  const ids = blockIds.map(uuidOf);
  const out = new Map();

  for (let i = 0; i < blockIds.length; i++) {
    const id = ids[i];
    let n = 8;

    while (
      n < id.length &&
      (id[n - 1] === '-' ||
        ids.some((other, j) => j !== i && other !== id && other.startsWith(id.slice(0, n))))
    ) {
      n++;
    }

    out.set(blockIds[i], `rex:${id.slice(0, n)}`);
  }

  return out;
}

/**
 * Canonical shortest unique `rex:<prefix>` for `blockId` among `existingBlockIds` (prevents
 * UUIDv7 8-hex-char collisions for blocks created in the same ~65.5 s bucket).
 */
export function disambiguateBlockAddress(blockId, existingBlockIds = []) {
  if (!blockId) {
    return null;
  }

  const all = [...existingBlockIds, blockId];

  return addressesFor(all).get(blockId) ?? blockAddress(blockId);
}

// ---- process & OSC 7501 status ----

/**
 * True when a foreground process is Claude Code under any path/name Rex reports, including
 * versioned native binaries (`~/.local/share/claude/versions/2.1.x` whose `name` is the version).
 */
export function isClaudeProcess(fg) {
  if (!fg || typeof fg !== 'object') {
    return false;
  }

  const paths = [fg.script, fg.argv0, fg.invoked_path, fg.path, fg.name]
    .filter(Boolean)
    .map((p) => String(p).replace(/^-/, ''));

  return paths.some((p) => basename(p) === 'claude' || /\/claude\/versions\/[^/]+$/.test(p));
}

// Rev 31 process schema advises script -> argv0 -> name precedence.
const programName = (fg) =>
  basename(String(fg?.script || fg?.argv0 || fg?.name || '')).replace(/^-/, '');

function agentAppOf(fg) {
  if (isClaudeProcess(fg)) {
    return 'claude-code';
  }

  return AGENT_APPS[programName(fg)] ?? null;
}

const UNKNOWN_STATUS = Object.freeze({
  status: null,
  statusUnknown: true,
  kind: null,
  app: null,
  title: null,
  msg: null,
  record: null,
});

/**
 * Interpret Rex's `block.method program_status` (`{ records: [...] }`) for `fgPid`.
 * Stale records whose `owner.pid` differs from `fgPid` are ignored. Root record omits `id`.
 * Child records persist when the root flips to `idle`, so any matching `blocked` child elevates
 * `status` to `'blocked'` (with `child.kind`) unless the root is already `'blocked'` or `'error'`.
 * Absent, unreadable, or unmapped states stay fail-closed (`status: null, statusUnknown: true`).
 */
export function rexStatus(programStatus, fgPid = null) {
  const raw = Array.isArray(programStatus) ? programStatus : programStatus?.records;

  if (!Array.isArray(raw) || !raw.length) {
    return { ...UNKNOWN_STATUS };
  }

  const fresh = raw.filter(
    (r) => r && typeof r === 'object' && (!fgPid || !r.owner?.pid || r.owner.pid === fgPid)
  );

  if (!fresh.length) {
    return { ...UNKNOWN_STATUS };
  }

  const root = fresh.find((r) => r.id == null || r.id === '') ?? null;
  const children = fresh.filter((r) => r.id != null && r.id !== '');
  const blockedChild = children.find((c) => c.state === 'blocked') ?? null;
  const childApp =
    blockedChild?.app ??
    blockedChild?.effective_app ??
    children.find((c) => c.effective_app || c.app)?.effective_app ??
    children.find((c) => c.app)?.app ??
    null;

  if (root && KNOWN_STATES.has(root.state)) {
    const elevated = root.state !== 'blocked' && root.state !== 'error' && Boolean(blockedChild);

    return {
      status: elevated ? 'blocked' : root.state,
      statusUnknown: false,
      kind: elevated ? (blockedChild.kind ?? null) : (root.kind ?? null),
      app: root.app ?? root.effective_app ?? childApp,
      title: root.title ?? null,
      msg: root.msg ?? (elevated ? (blockedChild.msg ?? null) : null),
      record: root,
    };
  }

  if (blockedChild) {
    return {
      status: 'blocked',
      statusUnknown: false,
      kind: blockedChild.kind ?? null,
      app: root?.app ?? root?.effective_app ?? childApp,
      title: root?.title ?? blockedChild.title ?? null,
      msg: blockedChild.msg ?? root?.msg ?? null,
      record: blockedChild,
    };
  }

  return {
    status: null,
    statusUnknown: true,
    kind: null,
    app: root?.app ?? root?.effective_app ?? childApp,
    title: root?.title ?? null,
    msg: root?.msg ?? null,
    record: root,
  };
}

// ---- server locality ----

let localServerCache = new WeakMap();

/** Reset the per-IO `whoami` locality cache (for tests). */
export function resetLocalServerCache() {
  localServerCache = new WeakMap();
}

function isLocalEndpoint(endpoint) {
  if (!endpoint) {
    return true;
  }

  const value = String(endpoint);

  if (value.startsWith('unix://') || value.startsWith('unix:')) {
    return true;
  }

  try {
    const { hostname } = new URL(value);

    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * True when the active Rex server is local (`unix://` or loopback), verified once per process via
 * `rex whoami --json` before binding local PID session files. Fails closed (`false`) if locality
 * cannot be verified; rethrows `BackendDown`.
 */
export function rexServerLocal(io = REX_IO, env = process.env) {
  if (typeof io?.whoami !== 'function') {
    return true;
  }

  const key = env.HERD_REX_SERVER ?? '';
  let byServer = localServerCache.get(io);

  if (byServer?.has(key)) {
    return byServer.get(key);
  }

  let local = false;

  try {
    const who = io.whoami();

    if (who?.endpoint) {
      local = isLocalEndpoint(who.endpoint);
    } else if (who?.principal?.transport) {
      local = who.principal.transport === 'unix';
    } else {
      local = Boolean(who && typeof who === 'object');
    }
  } catch (e) {
    if (e instanceof BackendDown) {
      throw e;
    }

    local = false;
  }

  if (!byServer) {
    byServer = new Map();
    localServerCache.set(io, byServer);
  }

  byServer.set(key, local);

  return local;
}

// ---- the window ----

// Every terminal block in a window, tiled or floating, in layer order.
function terminalBlocks(win) {
  return (win.layers ?? []).flatMap((layer) =>
    (layer?.blocks ?? []).filter((b) => b?.creator_name === TERMINAL)
  );
}

function buildTerminal(b, sessionId, winId, address, proc, statusRaw, unreadable) {
  const fg = proc?.foreground ?? null;
  const child = proc?.child ?? null;
  const name = programName(fg);
  const app = agentAppOf(fg);
  const parsedStatus = unreadable ? { ...UNKNOWN_STATUS } : rexStatus(statusRaw, fg?.pid ?? null);

  return {
    terminal: address,
    pane: b.block_id,
    session: sessionId,
    window: winId,
    label: b.label ?? '',
    app,
    status: parsedStatus.status,
    statusUnknown: parsedStatus.statusUnknown,
    statusKind: parsedStatus.kind,
    statusMsg: parsedStatus.msg,
    statusDetail: parsedStatus,
    foreground: app ?? (name || null),
    process: fg,
    child,
    ancestors: Array.isArray(proc?.ancestors) ? proc.ancestors : [],
    cwd: fg?.cwd ?? child?.cwd ?? null,
    exited: proc?.last_exit ?? null,
    unreadable,
  };
}

function readBlockState(io, sessionId, blockId, { withProcess = true, withStatus = true } = {}) {
  let proc = null;
  let statusRaw = null;
  let unreadable = null;

  if (withProcess) {
    try {
      proc = io.process(sessionId, blockId);
    } catch (e) {
      if (e instanceof BackendDown) {
        throw e;
      }

      unreadable = why(e);
    }
  }

  if (withStatus && !unreadable && typeof io.programStatus === 'function') {
    try {
      statusRaw = io.programStatus(sessionId, blockId);
    } catch (e) {
      if (e instanceof BackendDown) {
        throw e;
      }

      statusRaw = null;
    }
  }

  return { proc, statusRaw, unreadable };
}

async function readBlockStateAsync(io, sessionId, blockId) {
  const procFn = io.processAsync ?? io.process;
  const statusFn = io.programStatusAsync ?? io.programStatus;
  let proc = null;
  let statusRaw = null;
  let unreadable = null;

  const procTask = Promise.resolve()
    .then(() => procFn(sessionId, blockId))
    .then(
      (value) => {
        proc = value;
      },
      (e) => {
        if (e instanceof BackendDown) {
          throw e;
        }

        unreadable = why(e);
      }
    );

  const statusTask =
    typeof statusFn === 'function'
      ? Promise.resolve()
          .then(() => statusFn(sessionId, blockId))
          .then(
            (value) => {
              statusRaw = value;
            },
            (e) => {
              if (e instanceof BackendDown) {
                throw e;
              }

              statusRaw = null;
            }
          )
      : Promise.resolve();

  await Promise.all([procTask, statusTask]);

  return { proc, statusRaw, unreadable };
}

async function mapPool(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array(items.length);
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const i = next++;

      results[i] = await fn(items[i], i);
    }
  };

  await Promise.all(Array.from({ length: limit }, worker));

  return results;
}

function checkSessionsArray(raw) {
  if (raw === null || raw === undefined) {
    return [];
  }

  if (!Array.isArray(raw)) {
    throw new BackendDown('rex', 'session.list returned no sessions array');
  }

  return raw;
}

function checkViewShape(view, session) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) {
    throw new BackendDown('rex', `session.view ${session} returned no view object`);
  }

  if (view.windows !== null && view.windows !== undefined && !Array.isArray(view.windows)) {
    throw new BackendDown('rex', `session.view ${session} has unreadable windows field`);
  }

  const windows = view.windows ?? [];

  if (
    windows.some(
      (w) => !w || (w.layers !== null && w.layers !== undefined && !Array.isArray(w.layers))
    )
  ) {
    throw new BackendDown('rex', `session.view ${session} has unreadable layers field`);
  }

  return { ...view, windows };
}

/** Lightweight session list (`session.list` only, defensive against Go nil slice `null`). */
export function rexSessions(io = REX_IO) {
  let raw;

  try {
    raw = io.sessions();
  } catch (e) {
    throw e instanceof Refusal ? e : new BackendDown('rex', why(e));
  }

  return checkSessionsArray(raw);
}

// A session's view, checked: a shape herd can't read is an error; Go nil slices become [].
function viewOf(io, session) {
  let view;

  try {
    view = io.view(session);
  } catch (e) {
    throw e instanceof BackendDown
      ? e
      : new BackendDown('rex', `session.view ${session}: ${why(e)}`);
  }

  return checkViewShape(view, session);
}

async function viewOfAsync(io, session) {
  const viewFn = io.viewAsync ?? io.view;
  let view;

  try {
    view = await viewFn(session);
  } catch (e) {
    throw e instanceof BackendDown
      ? e
      : new BackendDown('rex', `session.view ${session}: ${why(e)}`);
  }

  return checkViewShape(view, session);
}

function loadViews(io) {
  const sessions = rexSessions(io);

  return sessions.map((session) => ({ session, view: viewOf(io, session.session_id) }));
}

/** Lightweight list of all terminal block IDs (`session.list` + `session.view` only). */
export function rexBlockIds(io = REX_IO) {
  return loadViews(io).flatMap(({ view }) =>
    (view.windows ?? []).flatMap((w) => terminalBlocks(w).map((b) => b.block_id))
  );
}

function assembleWindow(views, blockStates) {
  const blocks = views.flatMap(({ view }) => (view.windows ?? []).flatMap(terminalBlocks));
  const addresses = addressesFor(blocks.map((b) => b.block_id));
  const spaces = views.map(({ session, view }) => ({
    id: session.session_id,
    name: session.label ?? view.label ?? '',
    folder: null,
    tabs: (view.windows ?? []).map((win) => ({
      id: win.window_id,
      name: win.label ?? '',
      terminals: terminalBlocks(win).map((b) => {
        const state = blockStates.get(b.block_id) ?? {
          proc: null,
          statusRaw: null,
          unreadable: null,
        };

        return buildTerminal(
          b,
          session.session_id,
          win.window_id,
          addresses.get(b.block_id),
          state.proc,
          state.statusRaw,
          state.unreadable
        );
      }),
      views: [],
    })),
  }));

  return { spaces, addresses };
}

/**
 * Synchronous Rex window: spaces (Rex sessions) > tabs (windows) > terminals (terminal blocks),
 * each with `block.method process` and OSC 7501 `program_status`.
 */
export function rexWindow(io = REX_IO) {
  const views = loadViews(io);
  const blockStates = new Map();

  for (const { session, view } of views) {
    for (const win of view.windows ?? []) {
      for (const b of terminalBlocks(win)) {
        blockStates.set(b.block_id, readBlockState(io, session.session_id, b.block_id));
      }
    }
  }

  return assembleWindow(views, blockStates);
}

/**
 * Concurrent Rex window (bounded pool, default 8) to stay comfortably inside a caller's 3 s
 * timeout while keeping deterministic space/tab/block ordering.
 */
export async function rexWindowAsync(io = REX_IO, { concurrency = 8 } = {}) {
  const sessionsFn = io.sessionsAsync ?? io.sessions;
  let raw;

  try {
    raw = await sessionsFn();
  } catch (e) {
    throw e instanceof Refusal ? e : new BackendDown('rex', why(e));
  }

  const sessions = checkSessionsArray(raw);
  const views = await mapPool(sessions, concurrency, async (session) => ({
    session,
    view: await viewOfAsync(io, session.session_id),
  }));

  const targets = [];

  for (const { session, view } of views) {
    for (const win of view.windows ?? []) {
      for (const b of terminalBlocks(win)) {
        targets.push({ sessionId: session.session_id, blockId: b.block_id });
      }
    }
  }

  const probed = await mapPool(targets, concurrency, (t) =>
    readBlockStateAsync(io, t.sessionId, t.blockId)
  );
  const blockStates = new Map();

  for (let i = 0; i < targets.length; i++) {
    blockStates.set(targets[i].blockId, probed[i]);
  }

  return assembleWindow(views, blockStates);
}

/**
 * Lightweight single-target block lookup: scans `session.list` + `session.view` only, then queries
 * `process` and `program_status` strictly for the matched block (zero calls on unrelated blocks).
 */
export function rexFindBlock(io, address, { withProcess = true, withStatus = true } = {}) {
  if (typeof io === 'string') {
    return rexFindBlock(address ?? REX_IO, io, { withProcess, withStatus });
  }

  const activeIo = io ?? REX_IO;
  const normalized = normalizeRexAddress(address);

  if (!normalized) {
    throw new Refusal(`${address}: a Rex address is rex:<block id>; see herd --backend rex ls`, 2);
  }

  const id = normalized.slice(4);
  const views = loadViews(activeIo);
  const allBlocks = views.flatMap(({ view }) => (view.windows ?? []).flatMap(terminalBlocks));
  const addresses = addressesFor(allBlocks.map((b) => b.block_id));
  const hits = [];

  for (const { session, view } of views) {
    const space = { id: session.session_id, name: session.label ?? view.label ?? '', folder: null };

    for (const win of view.windows ?? []) {
      const tab = { id: win.window_id, name: win.label ?? '', terminals: [], views: [] };

      for (const b of terminalBlocks(win)) {
        if (uuidOf(b.block_id).startsWith(id)) {
          hits.push({ session: session.session_id, block: b.block_id, rawBlock: b, tab, space });
        }
      }
    }
  }

  if (hits.length > 1) {
    throw new Refusal(`${address} matches ${hits.length} Rex blocks; give more of the id`, 2);
  }

  if (hits.length === 0) {
    throw new RexNotFound(
      `${address}: no Rex terminal block with that id; see herd --backend rex ls`,
      2
    );
  }

  const hit = hits[0];
  const state = readBlockState(activeIo, hit.session, hit.block, { withProcess, withStatus });
  const terminal = buildTerminal(
    hit.rawBlock,
    hit.session,
    hit.tab.id,
    addresses.get(hit.block),
    state.proc,
    state.statusRaw,
    state.unreadable
  );

  hit.tab.terminals = [terminal];

  return {
    session: hit.session,
    block: hit.block,
    terminal,
    tab: hit.tab,
    space: hit.space,
    allBlockIds: allBlocks.map((b) => b.block_id),
  };
}

/** The block an address names in an already-loaded `window`, or throws a Refusal. */
export function resolve(address, window) {
  const normalized = normalizeRexAddress(address);

  if (!normalized) {
    throw new Refusal(`${address}: a Rex address is rex:<block id>; see herd --backend rex ls`, 2);
  }

  const id = normalized.slice(4);
  const hits = [];

  for (const space of window.spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      for (const t of tab.terminals ?? []) {
        if (uuidOf(t.pane).startsWith(id)) {
          hits.push({ session: space.id, block: t.pane, terminal: t, tab, space });
        }
      }
    }
  }

  if (hits.length === 1) {
    return hits[0];
  }

  if (hits.length > 1) {
    throw new Refusal(`${address} matches ${hits.length} Rex blocks; give more of the id`, 2);
  }

  throw new RexNotFound(
    `${address}: no Rex terminal block with that id; see herd --backend rex ls`,
    2
  );
}

/**
 * Tri-state probe for `sends.mjs` outbox verification:
 *   - `{ ok: true, detail }` when the block is live
 *   - `{ gone: true }` ONLY when affirmatively absent or exited (`last_exit` with no foreground)
 *   - `null` on `BackendDown` or any unreadable/ambiguous/timeout error (never marks `lost`).
 */
export function rexProbe(address, io = REX_IO) {
  let found;

  try {
    found = rexFindBlock(io, address, { withProcess: true, withStatus: false });
  } catch (e) {
    return e?.notFound ? { gone: true } : null;
  }

  if (found.terminal.unreadable) {
    return null;
  }

  if (!found.terminal.process?.pid && found.terminal.exited !== null) {
    return { gone: true };
  }

  const fg = found.terminal.process;
  const needArgv = Boolean(fg?.pid) && !isClaudeProcess(fg) && !isShell(found.terminal);
  const local = needArgv ? rexServerLocal(io) : true;
  const detail = detailOf(found, io, { readArgv: needArgv && local });

  return { ok: true, detail, session: found.session, block: found.block, found };
}

/**
 * PID list for a Rex block (`herd self` ancestry verification). Accepts raw `block:<uuid>`,
 * bare `<uuid>`, `rex:<8+hex>`, or `rex:block:<uuid>`.
 * Returns `{ ok: true, address, pids }` or `{ ok: false, gone: true }`; rethrows `BackendDown`.
 */
export function rexBlockPids(blockId, io = REX_IO) {
  const raw = String(blockId ?? '').trim();
  const candidate = raw.startsWith('rex:') ? raw : `rex:${uuidOf(raw)}`;

  let found;

  try {
    found = rexFindBlock(io, candidate, { withProcess: true, withStatus: false });
  } catch (e) {
    if (e instanceof BackendDown) {
      throw e;
    }

    if (e?.notFound) {
      return { ok: false, gone: true };
    }

    throw e;
  }

  const t = found.terminal;
  const rawPids = [t.child?.pid, t.process?.pid, ...(t.ancestors ?? []).map((a) => a?.pid)];
  const pids = [...new Set(rawPids.filter((p) => Number.isInteger(p) && p > 0))];

  return { ok: true, address: t.terminal, block: found.block, session: found.session, pids };
}

/**
 * hc's shape of a terminal's detail for transcript.mjs's `sessionOf`: foreground pid, exact argv
 * read from the kernel (Rex returns argv0 only), and cwd. Pass `readArgv: false` or
 * `preloadedArgv` to skip redundant `procargs.py` launches.
 */
export function detailOf(found, io = REX_IO, { preloadedArgv = undefined, readArgv = true } = {}) {
  const fg = found.terminal.process;

  if (!fg?.pid) {
    const state = found.terminal.exited !== null ? 'finished' : 'live';

    return { address: found.terminal.terminal, foreground: null, labels: {}, state };
  }

  const argv = preloadedArgv !== undefined ? preloadedArgv : readArgv ? io.argv(fg.pid) : null;
  const fallbackBin = isClaudeProcess(fg) ? 'claude' : fg.script || fg.argv0 || fg.name;

  return {
    address: found.terminal.terminal,
    state: 'live',
    labels: {},
    argv,
    status: found.terminal.statusDetail
      ? {
          state: found.terminal.status,
          kind: found.terminal.statusDetail.kind,
          app: found.terminal.statusDetail.app ?? found.terminal.app,
          title: found.terminal.statusDetail.title,
          msg: found.terminal.statusDetail.msg,
        }
      : null,
    foreground: { pid: fg.pid, argv: argv ?? [fallbackBin], cwd: fg.cwd ?? '' },
    exactArgv: Array.isArray(argv),
  };
}

function batchArgv(pids, io) {
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  const out = new Map();

  if (!unique.length) {
    return out;
  }

  if (typeof io.argvBatch === 'function') {
    const batch = io.argvBatch(unique);

    if (batch && typeof batch === 'object') {
      for (const pid of unique) {
        out.set(pid, Array.isArray(batch[String(pid)]) ? batch[String(pid)] : null);
      }

      return out;
    }
  }

  for (const pid of unique) {
    out.set(pid, io.argv(pid));
  }

  return out;
}

export const isShell = (terminal) => !terminal.app && SHELLS.has(terminal.foreground ?? '');

/** Whether `block` is the caller's own pane (REX_BLOCK, with or without its block: prefix). */
export const isSelf = (block, self) => Boolean(self) && uuidOf(block) === uuidOf(self);

/** The caller's own pane as a herd address, if it's in `window`. */
export function selfAddress(window, self) {
  for (const space of window.spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      const mine = (tab.terminals ?? []).find((t) => isSelf(t.pane, self));

      if (mine) {
        return mine.terminal;
      }
    }
  }

  return null;
}

// ---- effects ----

/** Session records matching `label` from either a `window` (`{ spaces }`) or raw `sessions[]`. */
function sessionsNamed(windowOrSessions, name) {
  if (Array.isArray(windowOrSessions)) {
    return windowOrSessions
      .filter((s) => (s.label ?? '') === name)
      .map((s) => ({ id: s.session_id, name: s.label ?? '' }));
  }

  return (windowOrSessions?.spaces ?? []).filter((s) => s.name === name);
}

/**
 * Opens `argv` in `folder` as a new window named `name` in the Rex session labeled `space` (or
 * explicit `sessionId`, created when missing), through the interactive login shell the way Herdr's
 * tabs start (`--interactive`). Returns `{ session, window, block, createdSpace }`.
 */
export function open(
  { space, sessionId = null, folder, argv, name, focus = false },
  windowOrSessions,
  io = REX_IO
) {
  if (sessionId) {
    const out = io.cli(windowNewArgs(sessionId, { folder, argv, name, focus }));

    return {
      session: sessionId,
      window: out.window_id ?? null,
      block: out.block_ids?.[0] ?? null,
      createdSpace: false,
    };
  }

  const named = sessionsNamed(windowOrSessions, space);

  if (named.length > 1) {
    throw new Refusal(
      `${named.length} Rex sessions are labeled ${oneLine(space)}; rename one first`,
      2
    );
  }

  if (named.length === 1) {
    const out = io.cli(windowNewArgs(named[0].id, { folder, argv, name, focus }));

    return {
      session: named[0].id,
      window: out.window_id ?? null,
      block: out.block_ids?.[0] ?? null,
      createdSpace: false,
    };
  }

  const out = io.cli(sessionNewArgs({ space, folder, argv, name }));
  const firstWindow = out.initial_windows?.[0] ?? null;

  return {
    session: out.session_id,
    window: firstWindow?.window_id ?? null,
    block: firstWindow?.block_ids?.[0] ?? null,
    createdSpace: true,
  };
}

/**
 * Why Rex can't take `name` as a session or window label, or null. rex reads a leading dash as an
 * option (`--server=…`, `--env=…`), and its `--` already marks where the agent's argv starts.
 */
export const labelProblem = (name) =>
  String(name ?? '').startsWith('-')
    ? `rex would read the name ${JSON.stringify(name)} as an option; pick one without a leading dash`
    : null;

function assertLabels(...names) {
  const problem = names.map(labelProblem).find(Boolean);

  if (problem) {
    throw new Refusal(`refused: ${problem} (herd new takes --space and --name)`, 2);
  }
}

export function windowNewArgs(session, { folder, argv, name, focus = false }) {
  assertLabels(name);

  return [
    'window',
    'new',
    ...(name ? [name] : []),
    '-s',
    session,
    '-c',
    folder,
    focus ? '--focus=true' : '--focus=false',
    '--interactive',
    '--json',
    '--',
    ...argv,
  ];
}

export function sessionNewArgs({ space, folder, argv, name }) {
  assertLabels(space, name);

  return [
    'new',
    space,
    '-c',
    folder,
    ...(name ? ['--window', name] : []),
    '--interactive',
    '--json',
    '--',
    ...argv,
  ];
}

const apiArgs = (method, args) => ['api', 'call', method, JSON.stringify(args)];

function sendKeyImpl(session, block, keys) {
  const list = Array.isArray(keys) ? keys : [keys];

  return rex(['send-key', '-s', session, '-b', block, ...list]);
}

function captureVtImpl(session, block, lines = 0) {
  const raw = rex(['capture', '-s', session, '-b', block, '--format=vt', '--trim']);
  const count = Number(lines);

  if (Number.isFinite(count) && count > 0) {
    const parts = raw.replace(/\s+$/, '').split('\n');

    return parts.slice(-count).join('\n');
  }

  return raw;
}

/** The calls behind each effect; tests swap in fakes. */
export const REX_IO = {
  sessions: () => rexJson(['api', 'call', 'session.list']).sessions ?? [],
  sessionsAsync: async () => (await rexJsonAsync(['api', 'call', 'session.list'])).sessions ?? [],
  view: (session) => rexJson(['api', 'call', '-s', session, 'session.view']),
  viewAsync: (session) => rexJsonAsync(['api', 'call', '-s', session, 'session.view']),
  process: (session, block) =>
    rexJson(apiArgs('block.method', { session_id: session, block_id: block, method: 'process' })),
  processAsync: (session, block) =>
    rexJsonAsync(
      apiArgs('block.method', { session_id: session, block_id: block, method: 'process' })
    ),
  programStatus: (session, block) =>
    rexJson(
      apiArgs('block.method', { session_id: session, block_id: block, method: 'program_status' })
    ),
  programStatusAsync: (session, block) =>
    rexJsonAsync(
      apiArgs('block.method', { session_id: session, block_id: block, method: 'program_status' })
    ),
  modes: (session, block) =>
    rexJson(apiArgs('block.method', { session_id: session, block_id: block, method: 'modes' })),
  write: (session, block, data) =>
    rexJson(
      apiArgs('block.method', {
        session_id: session,
        block_id: block,
        method: 'write',
        args: { data },
      })
    ),
  whoami: () => rexJson(['whoami', '--json']),
  argv: (pid) => {
    try {
      const out = execFileSync('/usr/bin/python3', [PROCARGS, String(pid)], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      return JSON.parse(out);
    } catch {
      return null;
    }
  },
  argvBatch: (pids) => {
    if (!pids.length) {
      return {};
    }

    try {
      const out = execFileSync('/usr/bin/python3', [PROCARGS, '--batch', ...pids.map(String)], {
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      return JSON.parse(out);
    } catch {
      return null;
    }
  },
  cli: (args) => rexJson(args, 30000),
  capture: (session, block) => rex(['capture', '-s', session, '-b', block, '--trim']),
  captureVt: captureVtImpl,
  paste: (session, block, text) =>
    rex(
      apiArgs('block.event', {
        session_id: session,
        block_id: block,
        event: { type: 'paste', payload: { text } },
      })
    ),
  key: sendKeyImpl,
  sendKey: sendKeyImpl,
  closeBlock: (session, block) =>
    rex(apiArgs('block.close', { session_id: session, block_id: block })),
  focusBlock: (session, block) =>
    rex(apiArgs('session.focus_block', { session_id: session, block_id: block })),
  apps: () => rexJson(apiArgs('client.list', { kinds: ['app'] })).clients ?? [],
  showSession: (client, session) =>
    rexJson(
      apiArgs('client.perform', {
        client_id: client,
        action: 'session.select',
        args: { session_id: session },
      })
    ),
  self: () => process.env.REX_BLOCK ?? null,
};

/** What `herd backend` prints for Rex. */
export const capabilities = {
  ls: 'yes (OSC 7501 program_status when emitted, else status unknown)',
  last: 'yes',
  deep: 'yes (Claude)',
  read: 'yes (rex capture, --json)',
  get: 'yes (foreground argv via procargs.py + OSC 7501 status)',
  keys: 'yes (rex send-key, normalized key names)',
  type: 'yes (raw block.method write; --paste uses block.event paste)',
  self: 'yes (REX_BLOCK with PID ancestry check)',
  send:
    'yes (one paste event + Enter, receipt from transcript; --lead by key script; ' +
    '--resume from the resume line on screen)',
  sends: 'yes',
  resend: 'yes',
  focus: 'partial: needs Rex.app Remote Control for session.select; refuses when the app refuses',
  close: 'yes (idle/done close directly; working/blocked/error/unknown need --working)',
  away: 'no: Rex has no hide-but-keep-running for a window',
  ack: 'no: Rex has no seen mark to keep in step',
  tidy: 'partial: plan only; --apply refuses (Rex cannot say which tab its app shows)',
  snapshot: 'yes',
  restore: 'yes (a snapshot from any backend, into Rex sessions named after its spaces)',
  new: 'yes (--json, --like, --wait-agent, --focus)',
  search: 'yes (transcripts on disk)',
  recent: 'yes (transcripts on disk)',
};

// ---- rows, as herd's commands read them ----

/**
 * herd's rows for the Rex window: each agent block joined to its session and transcript when the
 * Rex server is local (foreground pid -> session record -> transcript). Skips `procargs.py` for
 * Claude rows during `ls` (pid suffices), batches remaining PIDs in one `procargs.py --batch`
 * call, and primes `lsof` once when Codex/Antigravity blocks are present.
 */
export function rexRows(
  window,
  { rowsOf, sessionOf, transcriptOf, mtimeOf, primeSessions = null },
  io = REX_IO,
  { readClaudeArgv = false, argvCache = null } = {}
) {
  const terminals = (window.spaces ?? []).flatMap((s) =>
    (s.tabs ?? []).flatMap((t) => t.terminals ?? [])
  );
  const agents = terminals.filter((t) => t.app && t.process?.pid);
  const sessions = [];

  if (agents.length && rexServerLocal(io)) {
    const argvPids = agents
      .filter((t) => readClaudeArgv || !isClaudeProcess(t.process))
      .map((t) => t.process.pid);
    const loadedArgv = batchArgv(argvPids, io);

    if (argvCache) {
      for (const [pid, argv] of loadedArgv) {
        argvCache.set(pid, argv);
      }
    }

    const details = agents.map((t) => {
      const pid = t.process.pid;
      const preloadedArgv = loadedArgv.has(pid) ? loadedArgv.get(pid) : null;

      return { t, detail: detailOf({ terminal: t }, io, { preloadedArgv, readArgv: false }) };
    });

    const hasNonClaude = details.some(({ t }) => t.app === 'codex' || t.app === 'antigravity');

    if (hasNonClaude && typeof primeSessions === 'function') {
      try {
        primeSessions(details.map((d) => d.detail));
      } catch {
        // Fallback per-terminal lookup inside sessionOf.
      }
    }

    for (const { t, detail } of details) {
      let session = null;

      try {
        session = sessionOf(t.terminal, detail);
      } catch {
        // Unknown session: the row stays, without a transcript.
      }

      const path = session ? transcriptOf(session) : null;

      sessions.push({
        address: t.terminal,
        id: session?.id ?? null,
        program: session?.program ?? null,
        path,
        mtime: path ? mtimeOf(path) : 0,
      });
    }
  }

  const byAddress = new Map(terminals.map((t) => [t.terminal, t]));

  return rowsOf(window, { sessions }, null).map((r) => {
    const t = byAddress.get(r.address);

    return {
      ...r,
      label: t?.label ?? '',
      cwd: t?.cwd ?? null,
      exited: t?.exited ?? null,
      statusUnknown: t ? Boolean(t.statusUnknown) : true,
      statusKind: t?.statusDetail?.kind ?? null,
      statusMsg: t?.statusDetail?.msg ?? null,
      unreadable: t?.unreadable ?? null,
    };
  });
}

// ---- restore into Rex ----

function printableRexBin(env = process.env) {
  if (rexOnPath(env) && !env.HERD_REX_BIN) {
    return 'rex';
  }

  return rexBin(env) ?? REX_APP_CLI;
}

/**
 * Where `herd restore --backend rex` opens a snapshot's sessions: one Rex session per snapshot
 * space (found by label, created when missing), one window per entry, named after its tab.
 */
export function restoreTarget({ matches, shellQuote }, io = REX_IO, env = process.env) {
  const bin = printableRexBin(env);
  const line = (args) => [bin, ...rexCliArgs(args, env)].map(shellQuote).join(' ');
  const knownBlocks = [];

  const rememberBlock = (id) => {
    if (!id) {
      return null;
    }

    const addr = disambiguateBlockAddress(id, knownBlocks);

    knownBlocks.push(id);

    return addr;
  };

  return {
    name: 'rex',
    plan: (entries, window, live, { only = null, force = false, held = new Map() } = {}) => {
      knownBlocks.length = 0;

      for (const space of window?.spaces ?? []) {
        for (const tab of space.tabs ?? []) {
          for (const t of tab.terminals ?? []) {
            if (t?.pane) {
              knownBlocks.push(t.pane);
            }
          }
        }
      }

      const steps = [];
      const skipped = [];
      const planned = new Set();
      const made = new Set();

      for (const e of entries) {
        if ((only && !only.some((o) => matches(e, o))) || planned.has(e.session)) {
          continue;
        }

        planned.add(e.session);

        const whySkip =
          (live.has(e.session) && !force && 'already live in the window') ||
          (e.program !== 'claude' &&
            `${e.program} keeps no per-process session record, so herd can't rule out it ` +
              'running elsewhere') ||
          held.get(e.session) ||
          labelProblem(e.space) ||
          labelProblem(e.tab) ||
          (sessionsNamed(window, e.space).length > 1 &&
            `${sessionsNamed(window, e.space).length} Rex sessions are labeled ${oneLine(e.space)}`);

        if (whySkip) {
          skipped.push({ entry: e, why: whySkip });
          continue;
        }

        const args = { space: e.space, folder: e.cwd, argv: e.argv, name: e.tab };
        const existing = sessionsNamed(window, e.space)[0];

        if (existing) {
          steps.push({ entry: e, command: 'window', session: existing.id, args });
        } else if (!made.has(e.space)) {
          made.add(e.space);
          steps.push({ entry: e, command: 'new', args });
        } else {
          steps.push({ entry: e, command: 'window', spaceName: e.space, args });
        }
      }

      return { steps, skipped };
    },
    command: (step) =>
      step.command === 'new'
        ? line(sessionNewArgs(step.args))
        : line(windowNewArgs(step.session ?? `<id of ${step.spaceName}>`, step.args)),
    note: (step) => (step.spaceName ? ' (session id filled in once rex new has run)' : ''),
    apply: (step, made) => {
      if (step.command === 'new') {
        const out = io.cli(sessionNewArgs(step.args));

        made.set(step.args.space, out.session_id);

        return rememberBlock(out.initial_windows?.[0]?.block_ids?.[0]);
      }

      const session = step.session ?? made.get(step.spaceName);

      if (!session) {
        throw new Error(`Rex session ${step.spaceName} was not created`);
      }

      return rememberBlock(io.cli(windowNewArgs(session, step.args)).block_ids?.[0]);
    },
  };
}
