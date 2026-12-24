import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { titles } from './transcripts/titles.mjs';
import { INDEX } from './transcripts/catalog.mjs';
import { basename, join } from 'node:path';
import { flags } from './backend.mjs';
import { run } from './backends/herdr.mjs';
import * as rexMod from './backends/rex.mjs';
import { readCache } from './cache.mjs';
import { ago, clipped, rowsOf } from './fleet.mjs';
import { liveClaudeSessions } from './liveness.mjs';
import { oneLine } from './print.mjs';
import { feed } from './rows.mjs';
import { T3Down, threadLine, threadRows } from './t3.mjs';
import {
  antigravityTranscripts,
  claudeRoots,
  codexRollouts,
  mtimeOf,
  sessionOf,
  transcriptOf,
} from './transcripts/transcript.mjs';

const FIND = fileURLToPath(new URL('./transcripts/find.mjs', import.meta.url));

function titlesOf(paths) {
  if (!paths.length) {
    return { titles: {}, cwds: {} };
  }

  try {
    const out = titles(paths);

    return { titles: out?.titles ?? {}, cwds: out?.cwds ?? {} };
  } catch {
    return { titles: {}, cwds: {} };
  }
}

// Where a transcript's session lives in the window, if it does: "t75" or "".
function addressesByKey() {
  try {
    const cache = JSON.parse(readFileSync(INDEX, 'utf8'));

    return new Map(cache.sessions.map((s) => [s.id, s.address]));
  } catch {
    return new Map();
  }
}

// Live Rex rows from cache if fresh, else queried best-effort (null when Rex is down).
async function rexLiveRowsBestEffort() {
  const cached = readCache('rex');

  if (cached) {
    return cached;
  }

  try {
    const window = await rexMod.rexWindow();

    return await rexMod.rexRows(window, { rowsOf, sessionOf, transcriptOf, mtimeOf });
  } catch {
    return null;
  }
}

function claudeTranscriptFiles() {
  const found = [];
  const seen = new Set();

  for (const root of claudeRoots()) {
    const projects = join(root, 'projects');
    let dirs;

    try {
      dirs = readdirSync(projects);
    } catch {
      continue;
    }

    for (const dir of dirs) {
      let names;

      try {
        names = readdirSync(join(projects, dir));
      } catch {
        continue;
      }

      for (const name of names) {
        if (!name.endsWith('.jsonl')) {
          continue;
        }

        const path = join(projects, dir, name);

        if (!seen.has(path)) {
          seen.add(path);
          found.push(path);
        }
      }
    }
  }

  return found;
}

/** Disk-only fallback for `herd recent` when `hc` / Herdr is down or another backend is active. */
export function localRecentTranscripts(exclude = new Set(), limit = 10) {
  const all = [...claudeTranscriptFiles(), ...codexRollouts(), ...antigravityTranscripts()];

  return all
    .filter((p) => !exclude.has(p))
    .map((p) => [p, mtimeOf(p)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit);
}

function transcriptMeta(path) {
  if (path.includes('/.codex/')) {
    return { program: 'codex', id: basename(path, '.jsonl').slice(-36) };
  }

  const agy = /\/brain\/([0-9a-f-]{36})\/\.system_generated\/logs\/transcript\.jsonl$/.exec(path);

  if (agy) {
    return { program: 'antigravity', id: agy[1] };
  }

  return { program: 'claude', id: basename(path, '.jsonl').slice(-36) };
}

/** Cross-backend note naming live Claude sessions outside `backend`, or null when there are none. */
export function otherLiveClaudeNote(rows, backend, options) {
  const shown = new Set(rows.map((r) => r.session).filter(Boolean));
  const live = liveClaudeSessions(null, options);
  let outside = 0;

  for (const id of live.keys()) {
    if (!shown.has(id)) {
      outside++;
    }
  }

  return outside > 0
    ? `note: ${outside} live Claude session${outside === 1 ? '' : 's'} not in ${backend}`
    : null;
}

export async function search(argv, backend = 'herdr') {
  const f = flags(argv);
  const query = f.rest.join(' ').trim();

  if (!query) {
    return 'usage: herd search <query…> [--herdr]';
  }

  const scope = f.has('--herdr') ? 'herdr' : 'all';
  const encoded = run(process.execPath, [FIND, scope, query], 5000, { killSignal: 'SIGKILL' });
  const { hits, tooShort } = JSON.parse(encoded);

  if (tooShort) {
    return 'query too short';
  }

  const { titles, cwds } = titlesOf(hits.map((match) => match.p));
  let live;

  if (backend === 'rex') {
    const rows = (await rexLiveRowsBestEffort()) ?? [];

    live = new Map(rows.filter((r) => r.session).map((r) => [r.session, r.address]));
  } else {
    live = addressesByKey();
  }

  const now = Date.now();

  const lines = hits.map((r) => {
    const where = live.get(r.k) ?? r.k.slice(0, 8);
    const title = titles[r.p] ?? basename(cwds[r.p] ?? '');
    const when = r.ts ? ago(Date.parse(r.ts), now) : '';

    return `${where}  ${r.program} · ${oneLine(title)} · ${when}\n    ${r.role}: ${clipped(r.text, 200)}`;
  });

  return lines.length ? lines.join('\n') : `no match for ${query}`;
}

// T3 Code threads live in its server, not in a transcript on disk; they get their own block.
async function t3Recent(n) {
  try {
    const rows = await threadRows({ limit: n });
    const now = Date.now();

    return rows.length ? ['T3 Code:', ...rows.map((r) => threadLine(r, r.projectTitle, now))] : [];
  } catch (e) {
    return [e instanceof T3Down ? e.message : `T3 Code: unreadable (${e.message})`];
  }
}

export async function recent(argv, backend = 'herdr') {
  const n = Number(argv[0] ?? 10);
  let picked = null;

  if (backend === 'herdr') {
    try {
      const data = feed();

      if (Array.isArray(data?.recent)) {
        picked = data.recent.slice(0, n);
      }
    } catch {
      // Herdr / hc unreachable: fall back to scanning transcripts on disk.
    }
  }

  if (picked === null) {
    const exclude = new Set();

    if (backend === 'rex') {
      const rows = (await rexLiveRowsBestEffort()) ?? [];

      for (const r of rows) {
        if (r.path) {
          exclude.add(r.path);
        }
      }
    }

    picked = localRecentTranscripts(exclude, n);
  }

  const { titles, cwds } = titlesOf(picked.map(([p]) => p));
  const now = Date.now();

  return picked
    .map(([p, mtime]) => {
      const { program, id } = transcriptMeta(p);
      const title = titles[p] ?? '(untitled)';

      return `${id.slice(0, 8)}  ${program} · ${oneLine(basename(cwds[p] ?? ''))} · ${oneLine(title)} · ${ago(mtime, now)}`;
    })
    .concat(await t3Recent(Math.min(n, 5)))
    .join('\n');
}
