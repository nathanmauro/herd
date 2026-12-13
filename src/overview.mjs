import { styleText } from 'node:util';
import { BACKENDS, BackendDown, Refusal, addressBackend } from './backend.mjs';

const NAMES = { rex: 'Rex', herdr: 'Herdr', t3: 'T3 Code' };
const USAGE = 'usage: herd overview [rex herdr t3] [--fresh] [--json]';
const COLORS = new Map([
  ['working', 'cyan'],
  ['running', 'cyan'],
  ['blocked', 'yellow'],
  ['error', 'red'],
  ['done', 'green'],
]);

// Use the same projection as the real list commands. No on-disk fixtures, shell or auth needed.
const EXAMPLE = {
  rex: [
    {
      address: 'rex:a71a5001',
      app: 'codex',
      space: 'Atlas',
      tab: 'Terrain tiles',
      status: 'working',
    },
    {
      address: 'rex:a71a5002',
      app: 'claude-code',
      space: 'Atlas',
      tab: 'Pathfinding',
      status: 'blocked',
    },
  ],
  herdr: [
    { address: 't14', app: 'claude-code', space: 'Relay', tab: 'Clock drift', status: 'working' },
    { address: 't19', app: 'codex', space: 'Relay', tab: 'Replay tests', status: 'done' },
  ],
  t3: [{ threadId: 'c0ffee01', projectTitle: 'Prism', title: 'Color profiles', status: 'running' }],
};

// Single-line labels can include user input or terminal escape sequences.
function label(value, fallback = '—') {
  const plain = String(value ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return plain || fallback;
}

function project(backend, row) {
  const thread = backend === 't3';
  const id = thread ? row.threadId : row.address;

  if (typeof id !== 'string' || !id || /\s/.test(id) || id.startsWith('-') || label(id) !== id) {
    throw new Error('missing or invalid address in response');
  }

  const address = thread ? 't3:' + id : id;

  if (addressBackend(address) !== backend) {
    throw new Error('missing or invalid address in response');
  }

  return {
    address,
    status: label(row.status, 'unknown'),
    agent: label(thread ? row.model : row.program || row.app, thread ? 'thread' : 'unknown'),
    space: label(thread ? row.projectTitle : row.space),
    title: label(thread ? row.title : row.tab),
  };
}

function source(backend, rows) {
  return { backend, sessions: rows.map((row) => project(backend, row)) };
}

export function demo() {
  return {
    demo: true,
    sources: Object.entries(EXAMPLE).map(([backend, rows]) => source(backend, rows)),
  };
}

export async function overview(argv, list) {
  const requested = argv.filter((arg) => arg !== '--json' && arg !== '--fresh');
  const names = requested.length ? requested : ['rex', 'herdr'];

  if (names.some((name) => !BACKENDS.includes(name)) || new Set(names).size !== names.length) {
    throw new Refusal(USAGE, 2);
  }

  const flags = argv.includes('--fresh') ? ['--json', '--fresh'] : ['--json'];
  const sources = [];

  // Each adapter gets only its own list request. A down backend is distinct from an empty one.
  for (const backend of names) {
    try {
      const rows = JSON.parse(await list(backend, flags));

      sources.push(source(backend, rows));
    } catch (err) {
      // Adapter errors may contain command output, server paths or credentials.
      const error = err instanceof BackendDown ? 'backend unavailable' : 'could not read sessions';

      sources.push({ backend, error });
    }
  }

  return { demo: false, sources };
}

function fit(text, width) {
  const chars = Array.from(text);

  return chars.length > width ? chars.slice(0, width - 1).join('') + '…' : text.padEnd(width);
}

export function formatOverview(report, color = false, width = 100) {
  const paint = (name, value) =>
    color ? styleText(name, value, { validateStream: false }) : value;
  const count = report.sources.reduce((sum, one) => sum + (one.sessions?.length || 0), 0);
  const suffix = report.demo ? '   DEMO' : '';
  const lines = [
    paint('bold', 'HERD') + suffix + '   /   ' + count + (count === 1 ? ' session' : ' sessions'),
  ];

  for (const { backend, sessions, error } of report.sources) {
    const heading = paint('bold', NAMES[backend]);

    lines.push('', heading);

    if (error) {
      lines.push('  ' + paint('red', error) + '   Try herd --backend ' + backend + ' ls');
      continue;
    }

    if (!sessions.length) {
      lines.push('  No sessions');
    }

    for (const row of sessions) {
      const tint = COLORS.get(row.status) ?? 'gray';
      const status = row.status === 'blocked' ? 'needs you' : row.status;
      const agent = row.agent === 'claude-code' ? 'claude' : row.agent;
      const prefix = '  ' + paint(tint, '● ' + fit(status, 10)) + '  ';
      const location = row.space + ' / ' + row.title;
      const id = row.address.padEnd(14);
      const available = width - id.length - 30;

      if (available < 21) {
        lines.push(prefix + row.address);
        lines.push('    ' + fit(agent + '  /  ' + location, Math.max(10, width - 4)).trimEnd());
        continue;
      }

      const description = fit(location, available).trimEnd();

      lines.push(prefix + id + '  ' + paint('gray', fit(agent, 10)) + '  ' + description);
    }
  }

  return lines.join('\n');
}
