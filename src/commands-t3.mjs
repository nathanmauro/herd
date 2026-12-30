// herd's commands on the T3 Code backend (`herd --backend t3 …`), over t3.mjs (t3d). T3 is
// threads, not panes: ls, last, read (messages, not a screen), send and new map onto it; what
// needs a pane or a screen refuses. Addresses are t3:<thread>, the short id t3d prints or a
// full thread id.
import { BackendDown, Refusal, Unsupported } from './backend.mjs';
import { newCommand } from './new.mjs';
import { sendsCommand } from './sends.mjs';
import { COMMANDS as T3D, T3Down, threadLine, threadOf, threadRows } from './t3.mjs';

/** What `herd backend` prints for T3 Code. */
export const t3Capabilities = {
  self: 'yes (pane env + PID ancestry)',
  ls: 'yes (threads across projects; status is the thread state)',
  get: 'not yet built',
  last: 'yes',
  deep: 'partial: only a thread imported from a Claude session whose transcript is on disk',
  read: 'partial: its last messages, not a screen',
  keys: 'no: T3 threads have no pane or terminal',
  type: 'no: T3 threads have no pane or terminal',
  send: 'yes (receipt: the message reads back as the latest user turn); not logged in herd sends',
  sends: 'yes (sends through other backends)',
  resend: 'no: T3 sends are not in the send log',
  focus: 'no: T3 opens a project, not a thread, and raises the app',
  close: 'not yet built (archive is not shown to stop a running turn)',
  away: 'not yet built (settle is not shown to keep a thread running)',
  ack: 'not yet built',
  tidy: 'not yet built',
  snapshot: 'no: T3 keeps every thread in its own server; nothing to record',
  restore: "no: T3 imports a project's last 30 days, not one session",
  new: 'yes (t3 thread start in the project holding the folder; T3 picks the provider)',
  search: 'yes (transcripts on disk)',
  recent: 'yes (transcripts on disk, then T3 threads)',
};

// An imported Claude thread is `import:<provider instance>:<claude session id>`.
const IMPORTED = /^import:claude[^:]*:([0-9a-f-]{36})$/i;

/** The Claude session a T3 thread resumes, or null for a native thread. */
export const claudeSessionOf = (threadId) => IMPORTED.exec(threadId)?.[1] ?? null;

function stripped(address) {
  const id = address.replace(/^t3:/i, '');

  if (!id || id.startsWith('-') || /\s/.test(id)) {
    throw new Refusal('give a thread ID after t3: (see herd overview t3)', 2);
  }

  return id;
}

// T3 down is a backend error, never an empty list.
async function t3Call(use) {
  try {
    return await use();
  } catch (e) {
    if (e instanceof T3Down) {
      throw new BackendDown('t3', e.message);
    }

    throw e;
  }
}

export const T3_IO = {
  rows: (options) => threadRows(options),
  threadOf: (address, options) => threadOf(address, options),
  last: (argv) => T3D.last(argv),
  read: (argv) => T3D.read(argv),
  send: (argv) => T3D.send(argv),
  start: (argv) => T3D.start(argv),
};

async function list(argv, shared, io) {
  const f = shared.flags(argv);
  const limit = Number(f.rest[0] ?? 15);
  const rows = await io.rows({ limit, subagents: f.has('--all') });

  if (f.has('--old')) {
    return f.has('--json') ? '[]' : 'no old tabs on t3 (lineage hooks cover Herdr tabs only)';
  }

  if (f.has('--json')) {
    return JSON.stringify(rows, null, 2);
  }

  const now = Date.now();
  const lines = rows.map((r) => `t3:${threadLine(r, r.projectTitle, now)}`);

  return [`latest ${rows.length} T3 threads`, ...lines].join('\n');
}

const needsAddress = (argv, usage) => {
  const first = argv.find((a) => !a.startsWith('--'));

  if (!first) {
    throw new Refusal(usage, 2);
  }

  return first;
};

const withAddress = (argv, address) => argv.map((a) => (a === address ? stripped(a) : a));

async function read(argv, io) {
  const address = needsAddress(argv, 'usage: herd read <t> [n]');
  const out = await io.read(withAddress(argv, address));

  return `(T3 has no screen: its last messages)\n${out}`;
}

/**
 * Sends through t3d, which confirms the message reads back as the thread's latest user turn.
 * A thread imported from a Claude session resumes that session id, so it refuses while that
 * session is live in a process anywhere (two writers on one transcript).
 */
async function send(argv, shared, io) {
  for (const flag of ['--lead', '--resume', '--expect-session', '--force']) {
    if (argv[0] === flag) {
      throw new Unsupported(`send ${flag}`, 't3', 'T3 threads have no pane or composer to steer');
    }
  }

  const [address, ...body] = argv;
  const words = body[0] === '--' ? body.slice(1) : body;

  if (!address || address.startsWith('-') || !words.join(' ').trim()) {
    throw new Refusal('usage: herd send <t3:thread> [--] <text…>', 2);
  }

  const threadId = await io.threadOf(stripped(address), { strict: true });
  const session = claudeSessionOf(threadId);
  const pid = session ? shared.liveElsewhere([session]).get(session) : null;

  if (pid) {
    throw new Refusal(
      `refused: ${address} resumes Claude session ${session}, which is live in process ${pid}; ` +
        'a T3 send would start a second writer. Send to that session instead',
      1
    );
  }

  return io.send([threadId, ...words]);
}

async function deep(argv, shared, io) {
  const address = needsAddress(argv, 'usage: herd deep <t> [--long]');
  const threadId = await io.threadOf(stripped(address), {});
  const session = claudeSessionOf(threadId);

  if (!session) {
    throw new Unsupported('deep', 't3', 'a native T3 thread has no Claude transcript to read');
  }

  return shared.deep(argv, () => ({ id: session, program: 'claude', cwd: '', name: '' }));
}

// herd new <folder> --task <text>: a thread in the T3 project that holds the folder.
function startNew(argv, io) {
  if (argv.includes('--')) {
    throw new Unsupported('new -- <argv>', 't3', 'T3 runs its own provider, not a command line');
  }

  return newCommand(argv, (spec) => {
    if (argv.includes('--space') || argv.includes('--name')) {
      throw new Unsupported(
        'new --space/--name',
        't3',
        'a T3 thread goes in the project holding the folder'
      );
    }

    if (!spec.task) {
      throw new Refusal('herd new on t3 needs --task <text>: a T3 thread starts with a message', 2);
    }

    return io.start([spec.folder, spec.task]);
  });
}

export function t3Commands(shared, io = T3_IO) {
  const t3 = (command) => (argv) => t3Call(() => command(argv));

  return {
    ls: t3((argv) => list(argv, shared, io)),
    last: t3((argv) => {
      const address = needsAddress(argv, 'usage: herd last <t> [--long]');

      return io.last(withAddress(argv, address));
    }),
    read: t3((argv) => read(argv, io)),
    send: t3((argv) => send(argv, shared, io)),
    deep: t3((argv) => deep(argv, shared, io)),
    new: t3((argv) => startNew(argv, io)),
    search: shared.search,
    t3: shared.t3,
    recent: shared.recent,
    sends: (argv) => sendsCommand(argv, shared.run),
  };
}
