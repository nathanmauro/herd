import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { flags } from './backend.mjs';
import * as herdr from './backends/herdr.mjs';
import { ROWS_MS, sharedRows } from './cache.mjs';
import {
  dropViews,
  isAgent,
  lineOf,
  ordered,
  rowsOf,
  summaryOf,
  withForeground,
} from './fleet.mjs';
import { lineageMap } from './guard.mjs';
import { readTail } from './transcripts/transcript.mjs';

const INDEXER = fileURLToPath(new URL('./transcripts/index-sessions.mjs', import.meta.url));

// Enough of a transcript's end to hold its last few timestamped rows.
const STAMP_BYTES = 64 * 1024;

export const herdrWindow = () => herdr.herdrWindow(withForeground, dropViews);

export const feed = () => herdr.json(process.execPath, [INDEXER]);

// The newest row timestamp near a transcript's end. Not its mtime: Claude rewrites finished
// transcripts (titles, blobs), which made a session idle since midnight read as active now.
function lastTurnAt(path) {
  try {
    const size = statSync(path).size;
    const { text } = readTail(path, Math.max(0, size - STAMP_BYTES), size);
    const stamps = [...text.matchAll(/"(?:timestamp|created_at)":"([^"]+)"/g)].map((m) =>
      Date.parse(m[1])
    );
    const newest = Math.max(...stamps.filter(Number.isFinite));

    return Number.isFinite(newest) ? newest : null;
  } catch {
    return null;
  }
}

// Every row in the window with its transcript, lineage record and last-turn age.
export function liveRows(window, sessions, lineage) {
  return withLastTurn(rowsOf(window, sessions, lineage));
}

export function withLastTurn(rows) {
  return rows.map((r) => ({
    ...r,
    at: (r.path && lastTurnAt(r.path)) ?? r.at,
  }));
}

export function list(argv) {
  const f = flags(argv);
  const now = Date.now();
  const maxAge = f.has('--fresh') ? 0 : ROWS_MS;
  const all = sharedRows(() => liveRows(herdrWindow(), feed(), lineageMap()), maxAge);
  const shown = all.filter((r) => f.has('--all') || isAgent(r));
  const rows = ordered(f.has('--old') ? shown.filter((r) => r.superseded) : shown);

  if (f.has('--json')) {
    return JSON.stringify(rows, null, 2);
  }

  return [summaryOf(rows), ...rows.map((r) => lineOf(r, now))].join('\n');
}
