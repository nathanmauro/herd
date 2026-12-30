#!/usr/bin/env node
// The T3 adapter uses the bundled CLI and a short-lived MCP session for cross-project queries.
// Only an explicit interrupt can use a separately approved standing grant.
//
//   herd t3 ls [n] [--all] [--json]    List recent threads across projects
//   herd t3 last <thread> [--long]     Show the last exchange
//   herd t3 read <thread> [n]          Read the last n messages
//   herd t3 send <thread> <text…>      Send and check the latest user turn
//   herd t3 start <project> <text…>    Start a thread by project name, ID or path
//   herd t3 interrupt <thread>         Stop a running turn
//   herd t3 auth [status|revoke]       Manage optional T3 consent
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ago, clipped } from './fleet.mjs';
import { oneLine, say } from './print.mjs';
import { grantStatus, savedGrant, signIn, signOut } from './t3auth.mjs';

const T3_HOME = process.env.T3CODE_HOME ?? join(homedir(), '.t3');
const T3_BIN = process.env.T3_BIN ?? join(T3_HOME, 'bin/t3');
const RUNTIME = join(T3_HOME, 'userdata/server-runtime.json');
const TOKEN_TTL = '5m';
const LIST_LIMIT = 500;
const BUSY = new Set(['preparing', 'queued', 'starting', 'running', 'waiting']);

export class T3Down extends Error {}

function t3(args, input) {
  return execFileSync(T3_BIN, args, {
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

const t3json = (args, input) => JSON.parse(t3([...args, '--json'], input));

/** The running server's origin, or a T3Down saying why there is none. */
export function serverOrigin(path = RUNTIME) {
  if (!existsSync(T3_BIN)) {
    throw new T3Down(`no t3 launcher at ${T3_BIN}; open T3 Code once to write it`);
  }

  let runtime;

  try {
    runtime = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new T3Down('T3 Code is not running (no server-runtime.json); open T3 Code (Nightly)');
  }

  try {
    process.kill(runtime.pid, 0);
  } catch {
    throw new T3Down(`T3 Code is not running (server pid ${runtime.pid} is gone); open it`);
  }

  return runtime.origin ?? `http://127.0.0.1:${runtime.port}`;
}

// MCP over streamable HTTP. The server refuses any request that carries an Origin header, and
// Node's fetch sends none.
class Mcp {
  constructor(origin, token) {
    this.url = `${origin}/mcp`;
    this.token = token;
    this.session = null;
    this.protocol = null;
    this.nextId = 0;
  }

  headers() {
    const out = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
    };

    if (this.session) {
      out['mcp-session-id'] = this.session;
    }

    if (this.protocol) {
      out['mcp-protocol-version'] = this.protocol;
    }

    return out;
  }

  async post(message) {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(message),
    });

    this.session = response.headers.get('mcp-session-id') ?? this.session;

    if (!response.ok) {
      throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
    }

    return payloadsOf(await response.text(), response.headers.get('content-type') ?? '');
  }

  async rpc(method, params) {
    const id = `t3d-${this.nextId++}`;
    const reply = (await this.post({ jsonrpc: '2.0', id, method, params })).find(
      (p) => p.id === id
    );

    if (!reply) {
      throw new Error(`MCP: no reply to ${method}`);
    }

    if (reply.error) {
      throw new Error(`MCP ${method}: ${reply.error.message ?? JSON.stringify(reply.error)}`);
    }

    return reply.result;
  }

  async open() {
    const init = await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't3d', version: '1' },
    });

    this.protocol = init.protocolVersion;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async call(tool, args = {}) {
    const result = await this.rpc('tools/call', { name: tool, arguments: args });

    if (result.isError) {
      throw new Error(`${tool}: ${result.content?.map((part) => part.text).join(' ')}`);
    }

    return result.structuredContent ?? result.content;
  }

  async close() {
    if (this.session) {
      await fetch(this.url, { method: 'DELETE', headers: this.headers() }).catch(() => {});
    }
  }
}

/** JSON-RPC payloads from a plain JSON or an SSE reply body. */
export function payloadsOf(text, type) {
  if (!type.includes('text/event-stream')) {
    return text.trim() ? [JSON.parse(text)].flat() : [];
  }

  return text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()));
}

/**
 * Runs `use(mcp)` with a token scoped to read and operate, issued for this call only and
 * revoked afterwards, even when `use` throws. With `granted`, it uses the standing grant from
 * `herd t3 auth` instead, when one is saved.
 */
export async function withMcp(use, { granted = false } = {}) {
  const origin = serverOrigin();
  const grant = granted ? savedGrant(origin) : null;

  if (grant) {
    const mcp = new Mcp(origin, grant.token);

    try {
      await mcp.open();

      return await use(mcp);
    } finally {
      await mcp.close();
    }
  }

  const issued = t3json([
    'auth',
    'session',
    'issue',
    '--subject',
    'mcp-client',
    '--scope',
    'orchestration:read',
    '--scope',
    'orchestration:operate',
    '--ttl',
    TOKEN_TTL,
    '--label',
    't3d',
  ]);
  const mcp = new Mcp(origin, issued.token);

  try {
    await mcp.open();

    return await use(mcp);
  } finally {
    await mcp.close();

    try {
      t3(['auth', 'session', 'revoke', issued.sessionId]);
    } catch {
      // The token still expires on its own in TOKEN_TTL.
    }
  }
}

/** The 8 characters `herd t3 ls` prints: the start of the id's last `:` segment. */
export const shortOf = (threadId) => threadId.split(':').pop().slice(0, 8);

const sessionKey = (threadId) => threadId.split(':').pop().toLowerCase();

/**
 * The one thread `address` names among `threads`: an exact id, or a unique short-id prefix.
 * One Claude session imported under two provider instances (`import:claudeAgent:<id>` and
 * `import:claudeAgent_sd:<id>`) is two threads with the same short id; reading takes the
 * newest copy, while `strict` (send, interrupt) makes the caller name the full id, since the
 * copies run under different accounts. Returns `{ thread }` or `{ why }`.
 */
export function pickThread(threads, address, { strict = false } = {}) {
  const exact = threads.find((t) => t.threadId === address);

  if (exact) {
    return { thread: exact };
  }

  const key = address.toLowerCase();
  const hits = threads.filter((t) => sessionKey(t.threadId).startsWith(key));
  const sessions = new Set(hits.map((t) => sessionKey(t.threadId)));

  if (hits.length === 1 || (hits.length > 1 && sessions.size === 1 && !strict)) {
    return { thread: newestFirst(hits)[0] };
  }

  if (sessions.size === 1) {
    const ids = hits.map((t) => t.threadId).join(', ');

    return { why: `${address} is one session imported ${hits.length} times; pick one: ${ids}` };
  }

  if (hits.length > 1) {
    return { why: `${address} matches ${sessions.size} threads; give more of the id` };
  }

  return { why: `${address}: no T3 thread with that id; see herd t3 ls` };
}

const newestFirst = (threads) =>
  [...threads].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

/** `threads` with each imported session's copies folded into one row carrying `copies`. */
export function foldCopies(threads) {
  const rows = new Map();

  for (const thread of threads) {
    const key = sessionKey(thread.threadId);
    const seen = rows.get(key);

    if (!seen) {
      rows.set(key, { ...thread, copies: 1 });
    } else {
      seen.copies += 1;
    }
  }

  return [...rows.values()];
}

// A project rooted at `/` holds every path.
const dirPrefix = (root) => (root.endsWith('/') ? root : `${root}/`);

/** The one project `name` names: a path inside it, its id, or its title (exact, then prefix). */
export function pickProject(projects, name) {
  const byId = projects.find((p) => p.id === name || p.id.startsWith(name));

  if (byId && name.length >= 8) {
    return { project: byId };
  }

  const path = existsSync(name) ? realpathSync(resolve(name)) : null;

  if (path) {
    const inside = projects
      .filter((p) => path === p.workspaceRoot || path.startsWith(dirPrefix(p.workspaceRoot)))
      .sort((a, b) => b.workspaceRoot.length - a.workspaceRoot.length);

    if (inside.length) {
      return { project: inside[0] };
    }
  }

  const lower = name.toLowerCase();
  const exact = projects.filter((p) => p.title.toLowerCase() === lower);
  const prefixed = projects.filter((p) => p.title.toLowerCase().startsWith(lower));
  const hits = exact.length ? exact : prefixed;

  if (hits.length === 1) {
    return { project: hits[0] };
  }

  if (hits.length > 1) {
    const titles = hits.map((p) => `${oneLine(p.title)} (${oneLine(p.workspaceRoot)})`).join(', ');

    return { why: `${name} matches ${hits.length} projects: ${titles}` };
  }

  return { why: `${name}: no T3 project by that name, id or path` };
}

export async function allProjects(mcp) {
  const projects = [];
  let cursor = 0;

  while (cursor !== null && cursor !== undefined) {
    const page = await mcp.call('t3_project_list', { cursor, limit: 100 });

    projects.push(...page.projects);
    cursor = page.nextCursor;
  }

  return projects;
}

const recentThreads = (mcp, { limit = LIST_LIMIT, subagents = false } = {}) =>
  mcp
    .call('t3_thread_list', { allProjects: true, includeSubagents: subagents, limit })
    .then((page) => page.threads);

// A full id skips the lookup; a short one needs the thread list.
export async function threadOf(address, { strict = false } = {}) {
  if (address.includes(':') || address.length >= 36) {
    return address;
  }

  const threads = await withMcp((mcp) => recentThreads(mcp, { subagents: true }));
  const { thread, why } = pickThread(threads, address, { strict });

  if (!thread) {
    throw new Error(why);
  }

  return thread.threadId;
}

/** One `herd t3 ls` row: short id, status, project, title, age. */
export function threadLine(thread, projectTitle, now) {
  const when = ago(Date.parse(thread.updatedAt), now);
  const busy = BUSY.has(thread.status) ? '▶ ' : '';
  const copies = thread.copies > 1 ? ` · ${thread.copies} imports` : '';
  const title = clipped(thread.title, 70);

  return `${shortOf(thread.threadId)}  ${busy}${thread.status} · ${oneLine(projectTitle ?? '?')} · ${title}${copies} · ${when}`;
}

/** `{ asked, said }`: the last user and assistant text in a thread's messages. */
export function lastSaid(messages) {
  const lastOf = (role) =>
    [...messages].reverse().find((m) => m.role === role && m.text?.trim())?.text ?? null;

  return { asked: lastOf('user'), said: lastOf('assistant') };
}

const show = (threadId, n) => t3json(['thread', 'show', threadId, '--messages', String(n)]);

function flags(argv) {
  const named = new Set(argv.filter((a) => a.startsWith('--')));
  const rest = argv.filter((a) => !a.startsWith('--'));

  return { has: (f) => named.has(f), rest };
}

/**
 * The newest top-level threads across projects, imported copies folded, for `herd t3 ls` and
 * `herd recent`.
 */
export async function threadRows({ limit = 15, subagents = false } = {}) {
  serverOrigin();

  return withMcp(async (mcp) => {
    const [threads, projects] = await Promise.all([
      recentThreads(mcp, { limit: limit * 2, subagents }),
      allProjects(mcp),
    ]);
    const titles = Object.fromEntries(projects.map((p) => [p.id, p.title]));

    return foldCopies(threads)
      .slice(0, limit)
      .map((thread) => ({ ...thread, projectTitle: titles[thread.projectId] }));
  });
}

async function list(argv) {
  const f = flags(argv);
  const limit = Number(f.rest[0] ?? 15);
  const rows = await threadRows({ limit, subagents: f.has('--all') });

  if (f.has('--json')) {
    return JSON.stringify(rows, null, 2);
  }

  if (!rows.length) {
    return 'no T3 threads';
  }

  const now = Date.now();
  const busy = rows.filter((r) => BUSY.has(r.status)).length;

  return [
    `${rows.length} T3 threads, ${busy} working`,
    ...rows.map((r) => threadLine(r, r.projectTitle, now)),
  ].join('\n');
}

async function last(argv) {
  const f = flags(argv);
  const [address] = f.rest;

  if (!address) {
    return 'usage: herd t3 last <thread> [--long]';
  }

  serverOrigin();
  const { thread, messages } = show(await threadOf(address), 40);
  const { asked, said } = lastSaid(messages);
  const width = f.has('--long') ? 4000 : 600;
  const age = ago(Date.parse(thread.updatedAt), Date.now());

  return [
    `${shortOf(thread.threadId)} · ${oneLine(thread.title)} · ${thread.status} · ${thread.model} · ${age === 'now' ? 'just now' : `${age} ago`}`,
    `asked: ${asked ? clipped(asked, width) : '(nothing yet)'}`,
    `said: ${said ? clipped(said, width) : '(nothing yet)'}`,
  ].join('\n');
}

async function read(argv) {
  const [address, n = '6'] = argv;

  if (!address) {
    return 'usage: herd t3 read <thread> [n]';
  }

  serverOrigin();
  const { thread, messages } = show(await threadOf(address), Number(n));
  const body = messages.map((m) => `${m.role}: ${m.text?.trim() ?? ''}`);

  return [
    `${shortOf(thread.threadId)} · ${oneLine(thread.title)} · ${thread.status}`,
    ...body,
  ].join('\n\n');
}

// The server's acceptance is a delivery and a message id; the receipt is that message showing
// up as the thread's latest user message when read back.
async function send(argv) {
  const [address, ...words] = argv;
  const text = words.join(' ');

  if (!address || !text.trim()) {
    return 'usage: herd t3 send <thread> <text…>';
  }

  serverOrigin();
  const threadId = await threadOf(address, { strict: true });
  const sent = t3json(['thread', 'send', threadId, '-'], text);
  const delivery = sent.delivery ?? sent.status ?? 'accepted';
  let latest;

  try {
    const { messages } = show(threadId, 20);

    latest = messages.findLast((m) => m.role === 'user');
  } catch {
    // The send already ran. A failed read-back cannot tell us it failed.
  }

  const landed =
    sent.messageId &&
    (latest?.id ?? latest?.messageId) === sent.messageId &&
    latest.text?.trim() === text.trim();

  if (!landed) {
    return (
      `${shortOf(threadId)}: server said ${delivery} (message ${sent.messageId ?? '?'}), ` +
      `delivery unconfirmed. Check herd t3 last ${threadId} before retrying.`
    );
  }

  return `${shortOf(threadId)}: ${delivery}, in the thread (run ${sent.runId ?? '?'})`;
}

async function start(argv) {
  const [name, ...words] = argv;
  const text = words.join(' ');

  if (!name || !text.trim()) {
    return 'usage: herd t3 start <project> <text…>';
  }

  serverOrigin();
  const projects = await withMcp(allProjects);
  const { project, why } = pickProject(projects, name);

  if (!project) {
    throw new Error(why);
  }

  const started = t3json(['thread', 'start', project.id, '-'], text);
  const threadId = started.threadId ?? started.id;

  return `${shortOf(threadId)}: started in ${oneLine(project.title)} (${started.status ?? 'starting'}); herd t3 last ${shortOf(threadId)}`;
}

async function interrupt(argv) {
  const [address] = argv;

  if (!address) {
    return 'usage: herd t3 interrupt <thread>';
  }

  serverOrigin();
  const threadId = await threadOf(address, { strict: true });
  let out;

  try {
    out = await withMcp((mcp) => mcp.call('t3_thread_interrupt', { threadId }), {
      granted: true,
    });
  } catch (e) {
    if (!/runtime_mode_escalation_denied/.test(e.message)) {
      throw e;
    }

    // MCP tokens from `t3 auth session issue` carry an approval-required ceiling, and the CLI,
    // the one full-access client, has no interrupt verb. A grant from `herd t3 auth` can carry more.
    const fix = savedGrant(serverOrigin())
      ? 'the t3d grant is below full access; run herd t3 auth and choose full access'
      : 'run herd t3 auth once to approve full-access interrupts, or stop it in T3 Code';

    throw new Error(`${shortOf(threadId)} runs full-access; ${fix}`);
  }

  const said = {
    interrupt_requested: 'interrupt requested',
    no_active_run: 'nothing running',
  };

  return `${shortOf(threadId)}: ${said[out.status] ?? out.status}`;
}

async function auth(argv) {
  const origin = serverOrigin();
  const [verb] = argv;

  if (verb === 'status') {
    return grantStatus(origin);
  }

  if (verb === 'revoke') {
    return signOut();
  }

  const grant = await signIn(origin, (line) => process.stderr.write(`${line}\n`));

  return `t3d grant: ${grant.access} until ${grant.expiresAt.slice(0, 10)}`;
}

export const COMMANDS = { ls: list, last, read, send, start, interrupt, auth };

/** Runs `t3d <argv>` (or `herd t3 <argv>`), returning the text to print and an exit code. */
export async function t3d(argv, name = 't3d') {
  const [first, ...rest] = argv;
  const implicitList = first === undefined || /^(--|\d)/.test(first);
  const command = implicitList ? list : Object.hasOwn(COMMANDS, first) ? COMMANDS[first] : null;

  if (!command) {
    return { out: `unknown: ${name} ${first}`, code: 2 };
  }

  try {
    return { out: await command(implicitList ? argv : rest), code: 0 };
  } catch (e) {
    const detail = e instanceof T3Down ? e.message : e.stderr?.toString().trim() || e.message;

    return { out: `${name} ${first ?? 'ls'} failed: ${detail}`, code: 1 };
  }
}

const invoked = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invoked) {
  const { out, code } = await t3d(process.argv.slice(2));

  say(out, process.argv.slice(2));
  process.exitCode = code;
}
