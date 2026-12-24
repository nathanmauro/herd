// Optional hooks: external programs herd asks before it closes or opens tabs. None ship with
// herd and none run unless configured, by env var or in ~/.config/herd/hooks.json:
//
//   lineage     HERD_LINEAGE_HOOK  terminal -> session lineage, and held work, for `tidy`
//   protect     HERD_PROTECT_HOOK  sessions in use that `close` and `tidy` must leave open
//   spawnGuard  HERD_SPAWN_GUARD   a launch policy `new` asks before opening a tab
//
// A hook is an absolute path, or in the file an argv array whose first item is one. Herd appends
// its request to that argv. A configured hook that is missing or broken fails closed.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { addressBackend } from './backend.mjs';
import { json } from './backends/herdr.mjs';
import { printable } from './print.mjs';

export const HOOKS_FILE = join(homedir(), '.config/herd/hooks.json');

const ENV_VARS = {
  lineage: 'HERD_LINEAGE_HOOK',
  protect: 'HERD_PROTECT_HOOK',
  spawnGuard: 'HERD_SPAWN_GUARD',
};

/**
 * The hook configured under `name`: null when none is, `{ argv }` when it is, or `{ error }` when
 * it is configured but unusable. The env var wins over the file.
 */
export function hookOf(name, { env = process.env, file = HOOKS_FILE } = {}) {
  const fromEnv = env[ENV_VARS[name]];

  if (fromEnv) {
    return checked(name, [fromEnv]);
  }

  if (!existsSync(file)) {
    return null;
  }

  let config;

  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return { error: `${file} is unreadable (${e.message})` };
  }

  const value = config?.[name];

  if (value === undefined || value === null) {
    return null;
  }

  return checked(name, [value].flat());
}

function checked(name, argv) {
  const [program] = argv;

  if (!argv.every((part) => typeof part === 'string' && part) || !isAbsolute(program)) {
    return { error: `the ${name} hook needs an absolute path` };
  }

  if (!existsSync(program)) {
    return { error: `the ${name} hook ${program} is missing` };
  }

  return { argv };
}

// Hooks are resolved once per run, on first use, so help and demo never read the config.
const resolved = new Map();

function configured(name) {
  if (!resolved.has(name)) {
    resolved.set(name, hookOf(name));
  }

  return resolved.get(name);
}

export const lineageHook = () => configured('lineage');
export const protectHook = () => configured('protect');
export const spawnGuardHook = () => configured('spawnGuard');

/** Runs `hook` with `args` appended; throws when the hook is absent or unusable. */
export function hookArgv(hook, args) {
  if (!hook) {
    throw new Error('no hook configured');
  }

  if (hook.error) {
    throw new Error(hook.error);
  }

  return [hook.argv[0], [...hook.argv.slice(1), ...args]];
}

/** Runs `hook` and parses the JSON it prints. */
export function hookJson(hook, args, timeout) {
  const [program, argv] = hookArgv(hook, args);

  return json(program, argv, timeout);
}

// The lineage hook's terminal map (terminal -> session, lineage, generation, state), or null
// with one note on stderr; callers then mark old tabs by their legacy name alone.
let lineageNoted = false;

export function lineageMap(hook = lineageHook()) {
  if (!hook) {
    return null;
  }

  try {
    const map = hookJson(hook, ['terminals', '--json'], 10000);

    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new Error('terminals --json printed no map');
    }

    return map;
  } catch (e) {
    noteLineage(e.stderr?.toString().trim() || e.message);

    return null;
  }
}

function noteLineage(why) {
  if (!lineageNoted) {
    process.stderr.write(
      `herd: lineage map unreadable (${printable(why)}); old tabs by name only\n`
    );
    lineageNoted = true;
  }
}

/**
 * Which sessions the protect hook says are in use, failing closed: `{ ok: true, ids }` with their
 * terminal and session ids (none when no hook is configured or it reports none), or
 * `{ ok: false, why }` when the hook errs, times out or reports anything but on or off.
 */
export function protectedLookup(hook = protectHook()) {
  if (!hook) {
    return { ok: true, ids: [], paneBackend: null };
  }

  let out;

  try {
    const [program, argv] = hookArgv(hook, []);

    out = execFileSync(program, argv, {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    return { ok: false, why: e.stderr?.toString().trim() || e.message };
  }

  try {
    return protectedIdsOf(JSON.parse(out));
  } catch {
    return { ok: false, why: 'the protect hook printed no JSON' };
  }
}

// The protect hook prints `{ phase, session: { pane_id, session_id } }`. Phase "on" names the
// session (its pane_id is the hc terminal under Herdr, or `rex:block:<uuid>` under Rex); "off"
// and "failed" mean none; anything else can't be ruled out.
export function protectedIdsOf(report) {
  const phase = report?.phase;

  if (phase === 'off' || phase === 'failed') {
    return { ok: true, ids: [], paneBackend: null };
  }

  if (phase !== 'on') {
    return { ok: false, why: `the protect hook reports ${phase ?? 'an unknown state'}` };
  }

  const paneId = report.session?.pane_id ?? null;
  const sessionId = report.session?.session_id ?? null;
  const ids = [];

  if (paneId) {
    ids.push(paneId);

    const lower = String(paneId).toLowerCase();

    if (lower.startsWith('rex:block:')) {
      // Match herd's Rex row.pane (`block:<uuid>`).
      ids.push(paneId.slice(4));
    } else if (lower.startsWith('hc:')) {
      ids.push(paneId.slice(3));
    }
  }

  if (sessionId) {
    ids.push(sessionId);
  }

  const paneBackend = paneId ? addressBackend(paneId) : null;

  return ids.length
    ? { ok: true, ids, paneBackend }
    : { ok: false, why: 'the protect hook is on but names no session' };
}
