import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { addressBackend } from './backend.mjs';
import { json } from './backends/herdr.mjs';

const BOSUN_BIN = process.env.HERD_BOSUN_BIN ?? join(homedir(), '.local/bin/bosun');

// Use only the configured provider so a failed override cannot silently change the source.
export const GUARD_CLIS = [
  process.env.HERD_GUARD_CLI || join(homedir(), '.local/bin/context-guard'),
];

// context-guard's terminal map (terminal -> session, lineage, generation, state), or null with
// one note on stderr; callers then mark old tabs by their legacy name alone.
let lineageNoted = false;

export function lineageMap(clis = GUARD_CLIS) {
  if (clis === GUARD_CLIS && !process.env.HERD_GUARD_CLI && !clis.some(existsSync)) {
    return null;
  }

  try {
    const map = json(guardCli(clis), ['terminals', '--json'], 10000);

    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new Error('terminals --json printed no map');
    }

    return map;
  } catch (e) {
    noteLineage(e.stderr?.toString().trim() || e.message);

    return null;
  }
}

export function guardCli(clis) {
  const cli = clis.find((p) => existsSync(p));

  if (!cli) {
    throw new Error('context-guard not found');
  }

  return cli;
}

function noteLineage(why) {
  if (!lineageNoted) {
    process.stderr.write(`herd: lineage map unreadable (${why}); old tabs by name only\n`);
    lineageNoted = true;
  }
}

/**
 * Which session Bosun's voice is on, failing closed: `{ ok: true, ids }` with its terminal and
 * session ids (none when Bosun is off or not installed), or `{ ok: false, why }` when the lookup
 * errs, times out or says anything but on or off.
 */
export function bosunLookup(bin = BOSUN_BIN) {
  if (!existsSync(bin)) {
    if (process.env.HERD_BOSUN_BIN === bin) {
      return { ok: false, why: 'configured Bosun binary is missing' };
    }

    return { ok: true, ids: [], paneBackend: null };
  }

  let out;

  try {
    out = execFileSync(bin, ['attach', 'panel', '--json'], {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, BOSUN_HERDR: 'core' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    return { ok: false, why: e.stderr?.toString().trim() || e.message };
  }

  try {
    return bosunIdsOf(JSON.parse(out));
  } catch {
    return { ok: false, why: 'bosun attach panel printed no JSON' };
  }
}

// `attach panel`: phase "on" names the session (its pane_id is the hc terminal under core, or
// `rex:block:<uuid>` under Rex); "off" and "failed" mean no voice; "starting" or "unknown"
// can't be ruled out.
export function bosunIdsOf(panel) {
  const phase = panel?.phase;

  if (phase === 'off' || phase === 'failed') {
    return { ok: true, ids: [], paneBackend: null };
  }

  if (phase !== 'on') {
    return { ok: false, why: `Bosun is ${phase ?? 'in an unknown state'}` };
  }

  const paneId = panel.session?.pane_id ?? null;
  const sessionId = panel.session?.session_id ?? null;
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
    : { ok: false, why: 'Bosun is on but names no session' };
}
