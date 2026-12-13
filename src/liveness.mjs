// The one invariant that spans every backend: at most one live process per agent session id.
// Claude keeps a record per running process in <claude root>/sessions/<pid>.json, whatever app
// the terminal belongs to, so herd can tell a session is live elsewhere (another backend, a
// plain terminal) before it starts a second copy. Codex and Antigravity have no such record;
// for them the answer is "unknown", never "not live".
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { claudeRoots, readJson } from './transcripts/transcript.mjs';

const squash = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();

function pidAlive(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// The start time ps reports, in the format Claude writes as procStart; null if ps can't say.
function startOf(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    return squash(out) || null;
  } catch {
    return null;
  }
}

/**
 * The live process for each of `ids` that Claude records as running it: Map id -> pid. When `ids`
 * is null/undefined, returns every live Claude session across all roots. A record whose pid is
 * gone, or now belongs to a process started at another time, doesn't count.
 */
export function liveClaudeSessions(
  ids = null,
  { roots = claudeRoots(), alive = pidAlive, start = startOf } = {}
) {
  const wanted = ids === null || ids === undefined ? null : new Set(ids);
  const live = new Map();

  for (const root of roots) {
    let names = [];

    try {
      names = readdirSync(join(root, 'sessions'));
    } catch {
      continue;
    }

    for (const name of names.filter((n) => /^\d+\.json$/.test(n))) {
      const record = readJson(join(root, 'sessions', name));
      const pid = Number.parseInt(name, 10);

      if (!record?.sessionId || (wanted && !wanted.has(record.sessionId)) || !alive(pid)) {
        continue;
      }

      // A start time ps can't give is unknown, and unknown counts as live.
      const started = record.procStart ? start(pid) : null;

      if (record.procStart && started && squash(record.procStart) !== squash(started)) {
        continue;
      }

      live.set(record.sessionId, pid);
    }
  }

  return live;
}
