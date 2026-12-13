import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CACHE, readJson, writeJsonAtomic } from './catalog.mjs';
import { runSyncOrThrow } from './exec-node.mjs';
import { keyOfPath, unescapeJson } from './search-shape.mjs';
import { ANTIGRAVITY_ROOTS, CODEX_HOMES, mtimeOf } from './transcript.mjs';

const TITLES = join(CACHE, 'titles.json');
const TITLE_MAX = 160;
const TAIL_BYTES = 262_144;
const HEAD_BYTES = 65_536;
const HEAD_MAX_BYTES = 4_194_304;

const TITLE_ROW = /"type":\s*"(custom-title|ai-title)"/;

function clipTitle(s) {
  const line = String(s ?? '')
    .split('\n')
    .find((l) => l.trim())
    ?.trim();

  if (!line) {
    return '';
  }

  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

// The last custom-title row wins, else the last ai-title. Title rows cluster near the end of
// a transcript, so the tail is read first and rg scans the whole file only when it has none.
function claudeTitle(path) {
  const size = statSync(path).size;
  const from = Math.max(0, size - TAIL_BYTES);
  const fd = openSync(path, 'r');
  const buffer = Buffer.alloc(size - from);

  readSync(fd, buffer, 0, buffer.length, from);
  closeSync(fd);

  let lines = buffer.toString('utf8').split('\n');

  if (!lines.some((l) => TITLE_ROW.test(l))) {
    const pattern = '"type": ?"(custom-title|ai-title)"';

    try {
      const text = runSyncOrThrow('rg', ['-N', '--no-filename', '-e', pattern, '--', path], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });

      lines = text.split('\n');
    } catch {
      lines = [];
    }
  }

  let custom = '';
  let ai = '';

  for (const line of lines) {
    if (!TITLE_ROW.test(line)) {
      continue;
    }

    try {
      const row = JSON.parse(line);

      if (row.type === 'custom-title' && row.customTitle) {
        custom = row.customTitle;
      } else if (row.type === 'ai-title' && row.aiTitle) {
        ai = row.aiTitle;
      }
    } catch {
      // A broken line is not a title.
    }
  }

  return clipTitle(custom || ai);
}

function readHead(path, bytes) {
  try {
    const fd = openSync(path, 'r');
    const buffer = Buffer.alloc(bytes);
    const n = readSync(fd, buffer, 0, bytes, 0);

    closeSync(fd);

    return buffer.toString('utf8', 0, n);
  } catch {
    return null;
  }
}

// The first `cwd` in a run of transcript lines, the last of which may be cut short: a whole
// row is decoded, a cut one is read for its first `cwd` field (inside a JSON string the quotes
// would be escaped, so that is a key).
function cwdIn(head) {
  for (const line of head.split('\n')) {
    if (!line.includes('"cwd":"')) {
      continue;
    }

    try {
      const row = JSON.parse(line);
      const cwd = typeof row.cwd === 'string' ? row.cwd : row.payload?.cwd;

      if (typeof cwd === 'string' && cwd) {
        return cwd;
      }
    } catch {
      const cut = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);

      if (cut) {
        return unescapeJson(cut[1]);
      }
    }
  }

  return '';
}

// The folder a transcript's session worked in, from the file's head: Claude writes `cwd` on
// its message rows from the first one (after the message, so a long pasted prompt pushes it
// past 64 KB and the head grows once), Codex on its session_meta row.
function cwdOf(path) {
  for (const bytes of [HEAD_BYTES, HEAD_MAX_BYTES]) {
    const head = readHead(path, bytes);

    if (head === null) {
      return '';
    }

    const cwd = cwdIn(head);

    if (cwd || head.length < bytes) {
      return cwd;
    }
  }

  return '';
}

function codexTitles(paths) {
  if (!paths.length) {
    return {};
  }

  const list = paths.map((p) => `'${p.replace(/'/g, "''")}'`).join(',');
  const sql =
    `select rollout_path, coalesce(name, '') as name, title, first_user_message as fum ` +
    `from threads where rollout_path in (${list})`;
  const titles = {};

  for (const home of CODEX_HOMES) {
    const db = join(home, 'state_5.sqlite');

    try {
      const text = runSyncOrThrow('sqlite3', ['-cmd', '.timeout 2000', '-json', db, sql], {
        encoding: 'utf8',
        timeout: 3000,
      });

      for (const row of JSON.parse(text || '[]')) {
        titles[row.rollout_path] ??= clipTitle(row.name || row.title || row.fum);
      }
    } catch {
      // No state db: the caller keeps its placeholder.
    }
  }

  return titles;
}

function antigravityMetaByPaths(paths) {
  if (!paths.length) {
    return {};
  }

  const byId = new Map(paths.map((p) => [keyOfPath(p).k, p]));
  const ids = [...byId.keys()].map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
  const sql =
    `select conversation_id as id, coalesce(title, '') as title, ` +
    `coalesce(workspace_uris, '[]') as uris from conversation_summaries ` +
    `where conversation_id in (${ids})`;
  const meta = {};

  for (const home of ANTIGRAVITY_ROOTS) {
    const db = join(home, 'conversation_summaries.db');

    if (!existsSync(db)) {
      continue;
    }

    try {
      const text = runSyncOrThrow('sqlite3', ['-cmd', '.timeout 2000', '-json', db, sql], {
        encoding: 'utf8',
        timeout: 3000,
      });

      for (const row of JSON.parse(text || '[]')) {
        const path = byId.get(row.id);

        if (!path || meta[path]?.title) {
          continue;
        }

        let cwd = '';

        try {
          const uri = JSON.parse(row.uris)?.[0] ?? '';

          cwd =
            typeof uri === 'string' && uri.startsWith('file://')
              ? decodeURIComponent(uri.slice(7))
              : '';
        } catch {
          cwd = '';
        }

        meta[path] = { title: clipTitle(row.title), cwd };
      }
    } catch {
      // Unreadable summary DB: keep placeholder.
    }
  }

  return meta;
}

// Titles and working folders for transcripts the index does not know, cached by path and
// mtime: `{ titles: { [path]: title }, cwds: { [path]: cwd }, misses: [path] }`. The overlay
// resumes an unknown session in its `cwd`, so that is answered for a title miss too.
export function titles(paths) {
  const cache = readJson(TITLES) ?? {};
  const result = {};
  const cwds = {};
  const misses = [];
  const codexWanted = [];
  const agyWanted = [];

  const answer = (path, entry) => {
    if (entry.title) {
      result[path] = entry.title;
    } else {
      misses.push(path);
    }

    if (entry.cwd) {
      cwds[path] = entry.cwd;
    }
  };

  for (const path of new Set(paths)) {
    const mtime = mtimeOf(path);
    const hit = cache[path];

    if (hit && hit.mtime === mtime && typeof hit.cwd === 'string') {
      answer(path, hit);

      continue;
    }

    if (!mtime) {
      misses.push(path);

      continue;
    }

    const prog = keyOfPath(path).program;

    if (prog === 'codex') {
      codexWanted.push(path);
    } else if (prog === 'antigravity') {
      agyWanted.push(path);
    } else {
      cache[path] = { mtime, title: claudeTitle(path), cwd: cwdOf(path) };
      answer(path, cache[path]);
    }
  }

  const fromDb = codexTitles(codexWanted);

  for (const path of codexWanted) {
    cache[path] = { mtime: mtimeOf(path), title: fromDb[path] ?? '', cwd: cwdOf(path) };
    answer(path, cache[path]);
  }

  const fromAgy = antigravityMetaByPaths(agyWanted);

  for (const path of agyWanted) {
    cache[path] = {
      mtime: mtimeOf(path),
      title: fromAgy[path]?.title ?? '',
      cwd: fromAgy[path]?.cwd ?? '',
    };
    answer(path, cache[path]);
  }

  writeJsonAtomic(TITLES, cache);

  return { titles: result, cwds, misses };
}
