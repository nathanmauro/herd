import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { Refusal, addressBackend, flags, stripHcPrefix } from './backend.mjs';
import * as herdr from './backends/herdr.mjs';
import { deepLines, deepOf, deepSummary } from './deep.mjs';
import { ago, clipped, lastWords } from './fleet.mjs';
import { oneLine } from './print.mjs';
import { parseUserStep } from './transcripts/antigravity.mjs';
import { classify, skipRow, textOf } from './transcripts/search-shape.mjs';
import { readTail, sessionOf, transcriptOf } from './transcripts/transcript.mjs';

// Enough transcript tail to hold the last exchange without reading a whole long session.
const TAIL_BYTES = 768 * 1024;

function inspectCommand(address, op) {
  return `herd --backend ${addressBackend(address)} ${op} ${address}`;
}

// The decoded human and assistant rows at the end of a transcript, in file order.
function tailRows(path) {
  const size = statSync(path).size;
  const { text } = readTail(path, Math.max(0, size - TAIL_BYTES), size);
  const rows = [];

  for (const line of text.split('\n')) {
    const { role } = classify(line);

    if (role !== 'human' && role !== 'assistant') {
      continue;
    }

    let row;

    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }

    if (!skipRow(row)) {
      const text =
        role === 'human' && typeof row.step_index === 'number'
          ? parseUserStep(row.content).text
          : textOf(row, role).join('\n');

      rows.push({ role, text });
    }
  }

  return rows;
}

export function last(argv, sessionFor = sessionOf, { stripHc = false } = {}) {
  const f = flags(argv);
  const [raw] = f.rest;

  if (!raw) {
    return 'usage: herd last <t> [--long]';
  }

  const address = stripHc ? stripHcPrefix(raw) : raw;
  const session = sessionFor(address);
  const path = session ? transcriptOf(session) : null;

  if (!path) {
    return `${address}: no local transcript found. Try ${inspectCommand(address, 'read')}`;
  }

  const { asked, said } = lastWords(tailRows(path));
  const width = f.has('--long') ? 4000 : 600;
  const age = ago(statSync(path).mtimeMs, Date.now());
  const when = age === 'now' ? 'just now' : `${age} ago`;

  const lines = [
    `${address} · ${session.program} · ${when}`,
    `asked: ${asked ? clipped(asked, width) : '(nothing yet)'}`,
    `said: ${said ? clipped(said, width) : '(nothing yet)'}`,
  ];

  // The main transcript only says a workflow started; point at where the work is.
  const busy = session.program === 'claude' ? deepSummary(deepOf(path), Date.now()) : [];

  if (busy.length) {
    lines.push(...busy, `more: ${inspectCommand(address, 'deep')}`);
  }

  return lines.join('\n');
}

export function deep(argv, sessionFor = sessionOf, { stripHc = false } = {}) {
  const f = flags(argv);
  const [raw] = f.rest;

  if (!raw) {
    return 'usage: herd deep <t> [--long]';
  }

  const address = stripHc ? stripHcPrefix(raw) : raw;
  const session = sessionFor(address);
  const path = session ? transcriptOf(session) : null;

  if (!path || session.program !== 'claude') {
    return `${address}: no local Claude transcript. Try ${inspectCommand(address, 'last')}`;
  }

  const head = `${address} · ${oneLine(session.name || basename(session.cwd))} · ${session.id.slice(0, 8)}`;

  return [head, ...deepLines(deepOf(path), Date.now(), { long: f.has('--long') })].join('\n');
}

function parseReadArgs(argv) {
  let jsonOut = false;
  let explicitLines = null;
  const rest = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--json') {
      jsonOut = true;
    } else if (arg === '--lines') {
      if (argv[i + 1] === undefined) {
        throw new Refusal('usage: herd read <t> [lines | --lines N] [--json]', 2);
      }

      explicitLines = Number(argv[++i]);
    } else if (arg.startsWith('--lines=')) {
      explicitLines = Number(arg.slice(8));
    } else if (arg.startsWith('--')) {
      throw new Refusal(`herd read: unknown option ${arg}`, 2);
    } else {
      rest.push(arg);
    }
  }

  if (explicitLines !== null && (!Number.isFinite(explicitLines) || explicitLines < 0)) {
    throw new Refusal('herd read: --lines must be a non-negative number', 2);
  }

  return { jsonOut, explicitLines, raw: rest[0] ?? null, posLines: rest[1] };
}

export function read(argv) {
  const { jsonOut, explicitLines, raw, posLines } = parseReadArgs(argv);

  if (!raw) {
    return 'usage: herd read <t> [lines | --lines N] [--json]';
  }

  const address = stripHcPrefix(raw);
  let text;

  try {
    if (explicitLines !== null) {
      text = herdr.screenOf(address, Math.trunc(explicitLines)).replace(/\s+$/, '');
    } else {
      const n = posLines === undefined ? 40 : Number(posLines);

      if (!Number.isFinite(n) || n < 0) {
        throw new Refusal('herd read: lines must be a non-negative number', 2);
      }

      const count = Math.trunc(n);
      const screen = herdr.screenOf(address).replace(/\s+$/, '').split('\n');

      text = count === 0 ? '' : screen.slice(-count).join('\n');
    }
  } catch (e) {
    if (herdr.isHcNotFound(e)) {
      process.stderr.write(`not found: ${raw}\n`);
      process.exitCode = 1;

      return jsonOut ? JSON.stringify({ error: 'not_found', address }) : null;
    }

    throw e;
  }

  if (jsonOut) {
    const lines = text ? text.split('\n').length : 0;

    return JSON.stringify({ backend: 'herdr', address, text, lines });
  }

  return text;
}

export function get(argv) {
  const f = flags(argv);
  const [raw] = f.rest;

  if (!raw) {
    throw new Refusal('usage: herd get <t> [--json]', 2);
  }

  const address = stripHcPrefix(raw);
  const res = herdr.getTerminal(address);

  if (!res.ok) {
    process.stderr.write(`not found: ${raw}\n`);
    process.exitCode = 1;

    return f.has('--json') ? JSON.stringify({ error: 'not_found', address }) : null;
  }

  const detail = res.detail;
  const where = detail.labels?.where ?? '';
  const colon = where.indexOf(': ');
  const space =
    (colon >= 0 ? where.slice(0, colon) : null) ?? detail.labels?.['herdr.space'] ?? null;
  const tab = (colon >= 0 ? where.slice(colon + 2) : null) ?? detail.labels?.['herdr.tab'] ?? null;
  const foreground = detail.foreground
    ? {
        pid: detail.foreground.pid ?? null,
        argv: Array.isArray(detail.foreground.argv) ? detail.foreground.argv : [],
        cwd: detail.foreground.cwd ?? null,
      }
    : null;
  const status = detail.status
    ? {
        state: detail.status.state ?? null,
        kind: detail.status.kind ?? null,
        app: detail.status.app ?? null,
        title: detail.status.title ?? null,
        msg: detail.status.msg ?? null,
      }
    : null;
  const record = {
    backend: 'herdr',
    address: detail.address || address,
    state: detail.state ?? 'live',
    foreground,
    status,
    statusKnown: Boolean(status && status.state !== null),
    space,
    tab,
    records: detail.records && typeof detail.records === 'object' ? detail.records : {},
  };

  if (f.has('--json')) {
    return JSON.stringify(record, null, 2);
  }

  const prog = foreground?.argv?.[0] ? basename(foreground.argv[0]) : null;

  return [record.address, record.state, status?.state ?? 'status unknown', prog, foreground?.cwd]
    .filter(Boolean)
    .join(' · ');
}

export function keys(argv) {
  const clean = argv[0] === '--' ? argv.slice(1) : argv;
  const [raw, ...rawKeys] = clean;

  if (!raw || !rawKeys.length) {
    throw new Refusal('usage: herd keys <t> <key...>', 2);
  }

  const address = stripHcPrefix(raw);
  const normalized = rawKeys.map(herdr.normalizeHerdrKey);

  try {
    herdr.pressKeys(address, normalized);
  } catch (e) {
    if (herdr.isHcNotFound(e)) {
      process.stderr.write(`not found: ${raw}\n`);
      process.exitCode = 1;

      return null;
    }

    throw e;
  }

  return `sent ${normalized.length} key${normalized.length === 1 ? '' : 's'} to ${address}`;
}

function parseTypeArgs(argv) {
  let paste = false;
  let i = 0;

  while (i < argv.length && argv[i].startsWith('--')) {
    if (argv[i] === '--') {
      i++;
      break;
    }

    if (argv[i] === '--paste') {
      paste = true;
      i++;
      continue;
    }

    throw new Refusal(`herd type: unknown option ${argv[i]}`, 2);
  }

  const raw = argv[i++] ?? null;

  if (argv[i] === '--paste') {
    paste = true;
    i++;
  }

  if (argv[i] === '--') {
    i++;
  }

  const words = argv.slice(i);
  const text = words.length ? words.join(' ') : '';

  return { paste, raw, text };
}

export function type(argv) {
  const { paste, raw, text } = parseTypeArgs(argv);

  if (!raw || !text) {
    throw new Refusal('usage: herd type <t> [--paste] <text>', 2);
  }

  const address = stripHcPrefix(raw);

  try {
    herdr.typeText(address, text, { paste });
  } catch (e) {
    if (herdr.isHcNotFound(e)) {
      process.stderr.write(`not found: ${raw}\n`);
      process.exitCode = 1;

      return null;
    }

    throw e;
  }

  return `typed ${text.length} char${text.length === 1 ? '' : 's'} into ${address}`;
}

export function focus(argv) {
  const [raw] = argv;

  if (!raw) {
    return 'usage: herd focus <t>';
  }

  const address = stripHcPrefix(raw);

  herdr.herdrDo('agent.focus', { terminal: address });

  return `showing ${address}`;
}
