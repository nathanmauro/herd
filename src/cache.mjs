import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// `herd ls` rows, shared across callers for a few seconds. Herdr keeps `rows.json`; other
// backends write `rows-<backend>.json` so caches never collide. HERD_ROWS_MS sets the age a
// caller accepts (0, or --fresh: always build).
export const CACHE_DIR = process.env.HERD_CACHE_DIR ?? join(homedir(), '.cache/herd');
export const ROWS_MS = Number(process.env.HERD_ROWS_MS ?? 10000);

function rowsCachePath(backend = 'herdr') {
  return join(CACHE_DIR, backend === 'herdr' ? 'rows.json' : `rows-${backend}.json`);
}

// A build takes well under this; a lock older than it was left by a builder that died.
const ROWS_LOCK_STALE_MS = 20000;
const ROWS_WAIT_MS = 15000;

function readRows(backend = 'herdr') {
  try {
    const cached = JSON.parse(readFileSync(rowsCachePath(backend), 'utf8'));

    return Number.isFinite(cached?.at) && Array.isArray(cached?.rows) ? cached : null;
  } catch {
    return null;
  }
}

function writeRows(rows, backend = 'herdr') {
  const file = rowsCachePath(backend);
  const tmp = `${file}.${process.pid}.tmp`;

  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), rows }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // An unwritable cache only costs the next caller a build of its own.
  }
}

export function forgetRows(backend = 'herdr') {
  try {
    unlinkSync(rowsCachePath(backend));
  } catch {
    // Nothing cached.
  }
}

export function readCache(backend = 'herdr', maxAge = ROWS_MS) {
  if (maxAge <= 0) {
    return null;
  }

  const hit = readRows(backend);

  return hit && hit.at >= Date.now() - maxAge ? hit.rows : null;
}

export function writeCache(rows, backend = 'herdr') {
  writeRows(rows, backend);
}

export function invalidateCache(backend = 'herdr') {
  forgetRows(backend);
}

function takeRowsLock(lockFile) {
  try {
    mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
    closeSync(openSync(lockFile, 'wx', 0o600));

    return true;
  } catch {
    // Held by another builder, or left by one that died.
  }

  try {
    if (Date.now() - statSync(lockFile).mtimeMs > ROWS_LOCK_STALE_MS) {
      unlinkSync(lockFile);
      closeSync(openSync(lockFile, 'wx', 0o600));

      return true;
    }
  } catch {
    // Another caller took it first.
  }

  return false;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function sharedRows(build, maxAge, backend = 'herdr') {
  const fresh = (cached, since) => cached && cached.at >= since;

  if (maxAge <= 0) {
    const rows = build();

    writeRows(rows, backend);

    return rows;
  }

  const hit = readRows(backend);

  if (fresh(hit, Date.now() - maxAge)) {
    return hit.rows;
  }

  const lockFile = `${rowsCachePath(backend)}.lock`;
  const waitFrom = Date.now();

  while (!takeRowsLock(lockFile)) {
    if (Date.now() - waitFrom > ROWS_WAIT_MS) {
      return build();
    }

    sleepSync(50);

    const built = readRows(backend);

    if (fresh(built, waitFrom)) {
      return built.rows;
    }
  }

  try {
    const rows = build();

    writeRows(rows, backend);

    return rows;
  } finally {
    try {
      unlinkSync(lockFile);
    } catch {
      // Already gone.
    }
  }
}
