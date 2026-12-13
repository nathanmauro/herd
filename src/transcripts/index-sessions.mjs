// Run the terminal lookups in one child so every CLI command gets a consistent snapshot.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runAsync, runSyncOrThrow } from './exec-node.mjs';
import { CLAUDE_PROJECTS, INDEX, writeJsonAtomic } from './catalog.mjs';
import { mtimeOf } from './transcript.mjs';

const RECENT = 40;

function hcLs() {
  try {
    const text = runSyncOrThrow('hc', ['ls', '--all', '--json'], {
      encoding: 'utf8',
      timeout: 5000,
    });

    return JSON.parse(text)?.terminals ?? [];
  } catch {
    return null;
  }
}

// The 40 newest main transcripts across all roots, as [path, mtime] pairs, newest first.
function recentTranscripts(exclude, codexRollouts, antigravityTranscripts = () => []) {
  const found = CLAUDE_PROJECTS.flatMap(claudeTranscriptsIn);

  found.push(...codexRollouts());
  found.push(...antigravityTranscripts());

  return found
    .filter((p) => !exclude.has(p))
    .map((p) => [p, mtimeOf(p)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, RECENT);
}

function claudeTranscriptsIn(projects) {
  const found = [];
  let dirs;

  try {
    dirs = readdirSync(projects);
  } catch {
    dirs = [];
  }

  for (const dir of dirs) {
    let names;

    try {
      names = readdirSync(join(projects, dir));
    } catch {
      continue;
    }

    for (const name of names) {
      if (name.endsWith('.jsonl')) {
        found.push(join(projects, dir, name));
      }
    }
  }

  return found;
}

// `hc get` for every terminal, a few at a time: each is a ~4 ms round trip, so 80 in a row
// cost a third of a second of wall clock. A failed one is null, as transcript.hcGet gives.
const HC_GET_AT_ONCE = 12;

function hcGetOne(address) {
  return new Promise((resolve) => {
    runAsync('hc', ['get', address, '--json'], { timeout: 5000 }, (error, text) => {
      try {
        resolve(error ? null : JSON.parse(text));
      } catch {
        resolve(null);
      }
    });
  });
}

async function hcGetAll(addresses) {
  const out = new Array(addresses.length).fill(null);
  let next = 0;

  const worker = async () => {
    while (next < addresses.length) {
      const i = next;

      next += 1;
      out[i] = await hcGetOne(addresses[i]);
    }
  };

  await Promise.all(Array.from({ length: HC_GET_AT_ONCE }, worker));

  return out;
}

async function sessions() {
  const transcript = await import('./transcript.mjs');
  const terminals = hcLs();

  if (!terminals) {
    throw new Error('Could not list Herdr terminals with hc.');
  }

  const found = [];
  const unresolved = [];
  const details = await hcGetAll(terminals.map((t) => t.address));

  transcript.primeSessions(details);

  for (const [i, t] of terminals.entries()) {
    const detail = details[i];
    const session = transcript.sessionOf(t.address, detail);

    if (!session) {
      unresolved.push({ address: t.address, agent: t.agent ?? '', why: 'no session' });

      continue;
    }

    const path = transcript.transcriptOf(session);

    if (!path) {
      unresolved.push({ address: t.address, agent: t.agent ?? '', why: 'no transcript' });

      continue;
    }

    const labels = detail?.labels ?? {};

    found.push({
      address: t.address,
      state: t.state ?? 'live',
      agent: t.agent ?? '',
      program: session.program,
      id: session.id,
      cwd: session.cwd || t.cwd || '',
      name: session.name,
      where: labels.where ?? t.where ?? '',
      space: labels['herdr.space'] ?? '',
      tab: labels['herdr.tab'] ?? '',
      path,
      mtime: mtimeOf(path),
    });
  }

  const exclude = new Set(found.map((s) => s.path));
  const index = {
    at: Date.now(),
    sessions: found,
    recent: recentTranscripts(exclude, transcript.codexRollouts, transcript.antigravityTranscripts),
    unresolved,
  };

  writeJsonAtomic(INDEX, index);
  process.stdout.write(JSON.stringify(index));
}

sessions().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
