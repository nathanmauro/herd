// rg narrows the files. Decode only the first useful hit in each conversation.
// This runs in a child process so local regex searches have a hard time limit.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_PROJECTS, INDEX, readJson } from './catalog.mjs';
import { stream } from './exec-node.mjs';
import { ANTIGRAVITY_ROOTS, CODEX_HOMES, mtimeOf } from './transcript.mjs';
import {
  classify,
  excerptOf,
  keyOfPath,
  matcherOf,
  parseQuery,
  partsOf,
  skipRow,
  unescapeJson,
} from './search-shape.mjs';

const LIMIT = 8;
const HOT_MAX_COUNT = 160;
const COLD_MAX_COUNT = 80;
const BATCH_FILES = 60;
const BUDGET_MS = { herdr: 1000, all: 2500 };
const BIG_LINE = 262_144;
const WINDOW = 240;
// The head of an rg match event, up to its path; and its first submatch after the text.
const EVENT_PATH = /^\{"type":"match","data":\{"path":\{"text":"((?:[^"\\]|\\.)*)"\}/;
const SUBMATCH = /"submatches":\[\{"match":\{"text":"(?:[^"\\]|\\.)*"\},"start":(\d+),"end":(\d+)/;

// Search subagents separately only if main transcripts found nothing.
const MAIN_GLOBS = [
  '*.jsonl',
  '!**/subagents/**',
  '!**/workflows/**',
  '!**/tool-results/**',
  '!*_full.jsonl',
];
const SUBAGENT_GLOBS = ['**/subagents/**/*.jsonl'];

function unique(list) {
  return [...new Set(list)];
}

// rg args shared by every call: JSON events, no messages, per-file match cap, smart case and
// literal/regex from the parsed query. A regex is anchored at the line start with a lazy run
// so rg reports one submatch per line (`\w` on its own reports one per character, and the JSON
// stream grows 30x); the fragment's own ranges come from the JS matcher on the decoded text.
function rgArgs(query, maxCount) {
  const args = ['--json', '--no-messages', '--color', 'never', '-m', String(maxCount)];

  if (!query.caseSensitive) {
    args.push('-i');
  }

  if (query.regex) {
    args.push('-e', `^[^\\n]*?(?:${query.pattern})`);
  } else {
    args.push('-F', '-e', query.pattern);
  }

  return args;
}

function globArgs(globs) {
  return globs.flatMap((g) => ['-g', g]);
}

// The kill switch of the rg now running, for the budget timer and the SIGTERM handler.
let stopCurrentRg = null;

// Runs rg and hands every complete stdout line to `onLine` as it arrives; `onLine` returns
// true to stop early. Resolves once rg has exited (or been killed). Chunks of a line still
// open are kept in a list and joined once a newline arrives, so a multi-megabyte event costs
// its size once, not once per 64 KB chunk.
function streamRg(args, onLine) {
  return new Promise((resolve) => {
    const child = stream('rg', args, { stdio: ['ignore', 'pipe', 'ignore'] });

    if (!child) {
      resolve({ error: 'rg not found' });

      return;
    }

    let carry = [];
    let stopped = false;

    const stop = () => {
      if (!stopped) {
        stopped = true;
        child.kill('SIGTERM');
      }
    };

    child.stdout.on('data', (chunk) => {
      if (stopped) {
        return;
      }

      carry.push(chunk);

      if (chunk.indexOf(0x0a) < 0) {
        return;
      }

      // Split on the bytes, so a character cut by a chunk boundary is decoded whole.
      const all = carry.length === 1 ? carry[0] : Buffer.concat(carry);
      const cut = all.lastIndexOf(0x0a);

      carry = cut + 1 < all.length ? [all.subarray(cut + 1)] : [];

      const lines = all.toString('utf8', 0, cut).split('\n');

      for (const line of lines) {
        if (line && onLine(line)) {
          stop();

          return;
        }
      }
    });

    child.on('error', () => resolve({ error: 'rg not found' }));
    child.on('close', (code) => {
      // rg uses 1 for a successful search with no matches.
      const failed = !stopped && code !== 0 && code !== 1;

      resolve({ error: failed ? 'ripgrep could not complete the search' : null });
    });

    stopCurrentRg = stop;
  });
}

class Results {
  constructor(query) {
    this.query = query;
    this.matcher = matcherOf(query);
    this.matches = new Map();
    this.subagent = false;
  }

  get full() {
    return this.matches.size >= LIMIT;
  }

  take(line) {
    const path = EVENT_PATH.exec(line)?.[1];

    if (!path || this.matches.has(keyOfPath(unescapeJson(path)).k)) {
      return false;
    }

    const hit = line.length > BIG_LINE ? this.bigLine(line, unescapeJson(path)) : this.event(line);

    if (hit) {
      this.matches.set(hit.k, hit);
    }

    return this.full;
  }

  hit(path, role, text, ts = null) {
    const { k, program } = keyOfPath(path);

    return { k, p: path, program, role, text, ts };
  }

  event(line) {
    let data;

    try {
      data = JSON.parse(line).data;
    } catch {
      return null;
    }

    const text = data?.lines?.text;
    const path = data?.path?.text;

    if (typeof text !== 'string' || typeof path !== 'string') {
      return null;
    }

    const { role } = classify(text);

    if (!role) {
      return null;
    }

    let row;

    try {
      row = JSON.parse(text);
    } catch {
      return null;
    }

    if (skipRow(row, { subagent: this.subagent })) {
      return null;
    }

    const ts = typeof row.timestamp === 'string' ? row.timestamp : null;

    for (const part of partsOf(row, role)) {
      const excerpt = excerptOf(part.text, this.matcher);

      if (excerpt) {
        return this.hit(path, role, excerpt, ts);
      }
    }

    return null;
  }

  // A line over 256 KB is not decoded: a 240-char window around the first hit is read straight
  // from the raw event, dropped when it is base64 image data, else classified by prefix only.
  bigLine(line, path) {
    const textAt = line.indexOf('"lines":{"text":"');

    if (textAt < 0) {
      return null;
    }

    const bodyAt = textAt + 17;
    const head = unescapeJson(line.slice(bodyAt, bodyAt + 400));
    const { role } = classify(head);

    if (!role) {
      return null;
    }

    // Anchor the submatch search after the escaped text, even for very large event payloads.
    const textEnd = line.indexOf('"},"line_number":', bodyAt);

    if (textEnd < 0) {
      return null;
    }

    const sub = SUBMATCH.exec(line.slice(textEnd));
    // A regex is anchored at the line start (rgArgs), so its hit is where the match ends.
    const hit = sub ? Number(this.query.regex ? sub[2] : sub[1]) : 0;
    const from = Math.max(bodyAt, bodyAt + hit - WINDOW / 2);
    const raw = line.slice(from, Math.min(from + WINDOW + 64, textEnd));

    if (raw.includes('\\"data\\":\\"') || /[A-Za-z0-9+/]{120}/.test(raw)) {
      return null;
    }

    // Twice: once for rg's JSON, once for the transcript row's own string escaping.
    const window = unescapeJson(unescapeJson(raw)).slice(0, WINDOW);
    const excerpt = excerptOf(window, this.matcher);

    return excerpt ? this.hit(path, role, excerpt) : null;
  }
}

async function listFiles(query, roots, globs) {
  if (!roots.length) {
    return [];
  }

  const args = ['-l', '--no-messages', '--color', 'never'];

  if (!query.caseSensitive) {
    args.push('-i');
  }

  if (!query.regex) {
    args.push('-F');
  }

  args.push(...globArgs(globs), '-e', query.pattern, '--', ...roots);

  const hits = [];

  const { error } = await streamRg(args, (line) => {
    hits.push(line);

    return false;
  });

  if (error) {
    throw new Error(error);
  }

  return hits
    .map((path) => [path, mtimeOf(path)])
    .sort((a, b) => b[1] - a[1])
    .map(([path]) => path);
}

// One search over explicit files, in batches so the argv stays small and the caps can stop
// between batches. Returns false once the reducer is full or the budget is spent.
async function searchFiles(reducer, query, files, maxCount, state) {
  for (let i = 0; i < files.length; i += BATCH_FILES) {
    if (reducer.full || state.over) {
      return false;
    }

    const batch = files.slice(i, i + BATCH_FILES);
    const { error } = await streamRg([...rgArgs(query, maxCount), '--', ...batch], (line) =>
      reducer.take(line)
    );

    if (error) {
      throw new Error(error);
    }
  }

  return !reducer.full && !state.over;
}

async function search(scope, query) {
  const reducer = new Results(query);
  const state = { over: false };
  const budget = setTimeout(() => {
    state.over = true;
    stopCurrentRg?.();
  }, BUDGET_MS[scope]);

  try {
    const index = readJson(INDEX);
    const indexPaths = unique((index?.sessions ?? []).map((s) => s.path).filter(Boolean));

    if (scope === 'herdr') {
      if (index) {
        await searchFiles(reducer, query, indexPaths, HOT_MAX_COUNT, state);
      }
    } else {
      const recent = (index?.recent ?? []).map(([path]) => path);
      const hot = unique([...indexPaths, ...recent]).filter(existsSync);

      let go = await searchFiles(reducer, query, hot, HOT_MAX_COUNT, state);

      if (go) {
        const known = new Set(hot);
        const agyBrains = ANTIGRAVITY_ROOTS.map((h) => join(h, 'brain')).filter(existsSync);
        const codex = CODEX_HOMES.map((h) => join(h, 'sessions'));
        const roots = [...CLAUDE_PROJECTS, ...codex, ...agyBrains].filter(existsSync);
        const rest = (await listFiles(query, roots, MAIN_GLOBS)).filter((p) => !known.has(p));

        go = await searchFiles(reducer, query, rest, COLD_MAX_COUNT, state);
      }

      if (go && !reducer.matches.size) {
        reducer.subagent = true;

        const agents = await listFiles(query, CLAUDE_PROJECTS.filter(existsSync), SUBAGENT_GLOBS);

        await searchFiles(reducer, query, agents, COLD_MAX_COUNT, state);
      }
    }

    return [...reducer.matches.values()];
  } finally {
    clearTimeout(budget);
  }
}

async function main() {
  const [scope, text] = process.argv.slice(2);
  const query = parseQuery(text);

  if (query.tooShort) {
    return { tooShort: true };
  }

  if (!Object.hasOwn(BUDGET_MS, scope)) {
    throw new Error('Expected herdr or all');
  }

  return { hits: await search(scope, query) };
}

try {
  console.log(JSON.stringify(await main()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
