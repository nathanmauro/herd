import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { flags, stripHcPrefix } from './backend.mjs';
import { focusedTab, herdrDo, json, run, terminalDetail } from './backends/herdr.mjs';
import { deepOf, deepSummary } from './deep.mjs';
import {
  READ_GRACE_MS,
  RECENT_PROMPT_MS,
  awayPlan,
  closePlan,
  isAgent,
  isExited,
  openHeldItems,
  recheckRefusal,
  rowsOf,
  tidyCounts,
  tidyLines,
  tidyPlan,
  withOutcomes,
} from './fleet.mjs';
import {
  advanceCursor,
  newestTurnOf,
  openBook,
  closedSince,
  hidIdleMs,
  readStateOf,
  recordClosed,
  recordSettled,
  settledBook,
} from './cursor.mjs';
import { hookJson, lineageHook, lineageMap, protectedLookup } from './hooks.mjs';
import { placeOf, printable } from './print.mjs';
import { feed, herdrWindow, liveRows } from './rows.mjs';
import { classify } from './transcripts/search-shape.mjs';
import { readTail } from './transcripts/transcript.mjs';

// Runs a close or put-away plan, or with --dry says what it would do: the read-back.
function carry(plan, [verb, done], dry) {
  const out = [];

  for (const s of plan.steps) {
    if (!dry) {
      herdrDo(s.command, s.args);
    }

    out.push(`${dry ? `would ${verb}` : done}: ${s.label}`);
  }

  out.push(...plan.refused.map((r) => `refused ${r.address}: ${r.why}`));

  if (plan.refused.length) {
    process.exitCode = 1;
  }

  return out.join('\n') || 'nothing to do';
}

export function close(argv) {
  const f = flags(argv);

  if (!f.rest.length) {
    return 'usage: herd close <t…> [--working] [--dry]';
  }

  const inUse = protectedLookup();

  if (!inUse.ok) {
    process.exitCode = 1;

    return `refused: cannot tell which sessions are in use (${inUse.why})`;
  }

  const rows = rowsOf(herdrWindow(), null);
  const inUseInHerdr = inUse.ids.length && (!inUse.paneBackend || inUse.paneBackend === 'herdr');

  if (
    inUseInHerdr &&
    !rows.some((row) => inUse.ids.includes(row.address) || inUse.ids.includes(row.pane))
  ) {
    process.exitCode = 1;

    return "refused: cannot find the in-use session's pane in this window";
  }

  const plan = closePlan(rows, f.rest.map(stripHcPrefix), {
    working: f.has('--working'),
    self: process.env.HC_TERMINAL_ID ? stripHcPrefix(process.env.HC_TERMINAL_ID) : null,
    inUse: inUse.ids,
    countViews: true,
  });

  return carry(plan, ['close', 'closed'], f.has('--dry'));
}

/**
 * `herd ack <t…>`: the user has taken in everything these sessions produced (read back to him,
 * say). Moves each one's read cursor to its newest turn and marks it seen in Herdr.app too.
 */
export function ack(argv) {
  const f = flags(argv);

  if (!f.rest.length) {
    return 'usage: herd ack <t…>';
  }

  const rows = rowsOf(herdrWindow(), feed(), null);
  const book = openBook();

  return f.rest
    .map(stripHcPrefix)
    .map((address) =>
      ackOne(
        rows.find((r) => r.address === address),
        address,
        book
      )
    )
    .join('\n');
}

function ackOne(row, address, book) {
  if (!row?.session) {
    process.exitCode = 1;

    return `refused ${address}: ${row ? 'no session on record for it' : 'not in the window'}`;
  }

  if (row.status === 'working' || row.status === 'blocked') {
    process.exitCode = 1;

    return `refused ${address}: still ${row.status}; ack it once it has finished`;
  }

  const newest = newestTurnOf(row.path);

  if (!newest) {
    process.exitCode = 1;

    return `refused ${address}: can't read its transcript`;
  }

  advanceCursor(book, row.session, newest, { how: 'ack', terminal: address, now: Date.now() });

  const turn = terminalDetail(address)?.turn;

  let marked = '';

  try {
    if (Number.isInteger(turn) && turn > 0) {
      run('hc', ['label', address, `herdr.seen=${turn}`]);
    }
  } catch (e) {
    marked = ` (Herdr's seen mark not set: ${e.message})`;
  }

  const upTo = new Date(newest.at).toISOString();

  return `read: ${address} ${placeOf(row)}, up to ${upTo}${marked}`;
}

export function away(argv) {
  const f = flags(argv);

  if (!f.rest.length) {
    return 'usage: herd away <t…> [--dry]';
  }

  const plan = awayPlan(rowsOf(herdrWindow(), null), f.rest.map(stripHcPrefix));

  return carry(plan, ['put away', 'put away'], f.has('--dry'));
}

// Where held work is checked: the lineage hook, pgrep, and the projects folder the hook
// reads transcripts from. Tests point these at fakes.
const HELD_TOOLS = {
  lineage: lineageHook,
  pgrep: 'pgrep',
  projects: join(process.env.CLAUDE_HOME ?? join(homedir(), '.claude'), 'projects'),
};

/**
 * Why a holder can't be closed yet, or null once nothing it holds is left: each item its
 * `.holding` record lists is over by the lineage hook's own reading, its
 * foreground process has no children, and its transcript shows no live workflow or background
 * agent. Anything that can't be read counts as still held.
 */
export function heldWorkOf(row, detail, tools = HELD_TOOLS) {
  const parts = [heldItemsOf(row, tools), busyWorkOf(row, detail, tools)].filter(Boolean);

  return parts.length ? parts.join('; ') : null;
}

/**
 * What a session still runs, or null when nothing: child processes of its foreground (Claude
 * Code's git watcher aside) and any live workflow or background agent in its transcript.
 * Unreadable processes count as running.
 */
export function busyWorkOf(row, detail, tools = HELD_TOOLS) {
  const pid = detail?.foreground?.pid;
  const children = pid ? childrenOf(pid, tools.pgrep) : null;
  const processes = children ? null : "can't read its processes";
  const named = children?.length ? `processes: ${children.join(', ')}` : null;
  const claude = row.path && row.program === 'claude';
  const live = claude ? deepSummary(deepOf(row.path), Date.now()) : [];
  const scheduled = claude ? pendingOf(row.path).scheduled : [];
  const later = scheduled.length ? `scheduled: ${scheduled.join(', ')}` : null;
  const parts = [processes, named, ...live, later].filter(Boolean);

  return parts.length ? parts.join('; ') : null;
}

// The held items the lineage hook still counts in flight, or why that can't be told; null when
// every one has ended.
function heldItemsOf(row, tools) {
  if (!row.session) {
    return 'no session id to ask the lineage hook about';
  }

  let session;

  try {
    session = guardStatus(row.session, tools.lineage());
  } catch (e) {
    return `lineage hook status unreadable (${e.stderr?.toString().trim() || e.message})`;
  }

  return openHeldItems(session, guardSeesTranscript(session, tools.projects));
}

function guardStatus(sid, hook) {
  const report = hookJson(hook, ['status', '--session', sid, '--json'], 20000);

  return report?.session ?? null;
}

// The lineage hook finds no in-flight work in a transcript it can't find, so an empty list only
// counts when it reads the same file: the sensor's path, else <projects>/*/<sid>.jsonl.
function guardSeesTranscript(session, projects) {
  const recorded = session?.sensor?.transcript_path;

  if (recorded && existsSync(recorded)) {
    return true;
  }

  try {
    return readdirSync(projects).some((d) =>
      existsSync(join(projects, d, `${session.session_id}.jsonl`))
    );
  } catch {
    return false;
  }
}

// Names of a process's children that can be holding work; [] when it has none, null when they
// can't be read. Claude Code's own git watcher is left out: it runs for the session's whole life.
function childrenOf(pid, pgrep = 'pgrep') {
  let out;

  try {
    out = run(pgrep, ['-lf', '-P', String(pid)], 5000);
  } catch (e) {
    // pgrep exits 1 when nothing matched.
    return e.status === 1 ? [] : null;
  }

  const children = childCommands(out);

  if (!children) {
    return null;
  }

  // A command line that runs over several lines is a script someone wrote, never plumbing.
  return children
    .filter((child) => child.lines > 1 || !isSessionPlumbing(child.command))
    .map((child) => basename(child.command.split(/\s+/)[0]) || '?');
}

const CHILD_START = /^\s*\d+\s+(\S.*)$/;

// pgrep's listing as one entry per child: its command line's first line and how many lines it
// spans. A command line can carry newlines (a `python3 -c` script, a heredoc), and its later
// lines are not more children. Null when the listing doesn't start with a pid.
function childCommands(listing) {
  const children = [];

  for (const line of listing.split('\n')) {
    const start = CHILD_START.exec(line);

    if (start) {
      children.push({ command: start[1].trim(), lines: 1 });
    } else if (line.trim() && !children.length) {
      return null;
    } else if (line.trim()) {
      children.at(-1).lines += 1;
    }
  }

  return children;
}

// The wrapper Claude Code starts about five seconds after launch, in every session in a git
// repo: `git fsmonitor--daemon run` tied to the session's stdin so it dies with it. Matched
// whole, start and end, so any other command (or a changed wrapper) still counts as work.
const GIT_WATCHER = new RegExp(
  '^/bin/sh -c exec 3<&0; "\\$@" & watcher=\\$!; \\(read -r _ <&3; kill 0\\) & ' +
    'stopper=\\$!; wait \\$watcher; kill \\$stopper sh (?:\\S*/)?git ' +
    '-c protocol\\.ext\\.allow=never .* fsmonitor--daemon run$'
);

/** Whether a child's command line is Claude Code's git watcher, not work the session holds. */
export const isClaudeGitWatcher = (command) => GIT_WATCHER.test(command);

// The name of a stdio MCP server: mcp, mcp-remote, mcp-server, weather_mcp.stdio. A name that only
// mentions mcp (train_mcp, mcp-migrate) may be a job.
const SERVER_NAME = /^mcp$|(^|[-_.])mcp[-_.]?(server|stdio|remote|proxy|bridge)$/i;

// The usual name of a published server: mcp-server-git, mcp_server_git. As a loose script it could
// be mcp-server-migrate, so this counts for a package, a module or a program in a bin folder.
const SERVER_FAMILY = /^mcp[-_]server[-_]/i;

// A package is published under its name, so there "weather-mcp" counts too.
const SERVER_PACKAGE = /[-_]mcp$/i;

// How a package runner's command line starts, up to the package. Any other option before it could
// take a value, which would then read as the package. A path names a folder, not a package, and
// npx reads "packages/weather-mcp" as one; only a scope brings a slash.
const PACKAGE_RUN =
  /^(?:\S*\/)?(?:npx|bunx|bun x|uvx|npm exec|pnpm dlx|yarn dlx|uv run|uv tool (?:uvx|run))(?: (?:-y|--yes|--))* ((?:@[\w.-]+\/)?\w[^\s/:]*)(?= |$)/;
// With --from, the package and the executable can differ. Require the same server name.
const UV_FROM = /^(?:\S*\/)?uvx --from (mcp-server-[\w.-]+) \1(?= |$)/;
const MCP_PACKAGE = /^@modelcontextprotocol\/server-[\w.-]+(?:@[\w.-]+)?$/;
const MODULE_RUN = /^(?:\S*\/)?python[\d.]* -m (\S+)/i;
const SCRIPT_RUN = /^(?:\S*\/)?(?:node|bun|python[\d.]*) ([^\s-]\S*)/i;

// Docker keeps its MCP server images under mcp/. Options whose value could hide another image
// (-e KEY=value, -v) leave the command unplaced.
const DOCKER_RUN =
  /^(?:\S*\/)?docker run(?: (?:-i|-t|-it|--rm|--init|--interactive|-e \w+))* mcp\/\w/;

// A script has an extension, or lies in a bin folder; anything else may be a folder's name.
const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]s|py)$/;
const IN_BIN = /\/\.?bin\/[^/]+$/;

/**
 * Whether a command line runs a stdio MCP server, going by the name of the program, script, module
 * or package it runs. A folder name or an argument with mcp in it says nothing: a job in
 * /code/weather-mcp is work, and so is anything this can't place.
 */
export function isMcpServer(command) {
  // The mcp CLI can run a user script. Its name alone cannot clear that work for closing.
  if (/(?:^|[ /])mcp(?:\.[cm]?[jt]s|\.py|@[^\s/]+)?\s+(?:run|dev)(?:\s|$)/i.test(command)) {
    return false;
  }

  const packaged = PACKAGE_RUN.exec(command)?.[1] ?? UV_FROM.exec(command)?.[1];

  if (packaged) {
    const name = basename(packaged).replace(/(?!^)@.*$/, '');

    return (
      MCP_PACKAGE.test(packaged) ||
      [SERVER_NAME, SERVER_FAMILY, SERVER_PACKAGE].some((shape) => shape.test(name))
    );
  }

  const module = MODULE_RUN.exec(command)?.[1];

  if (module) {
    return SERVER_NAME.test(module) || SERVER_FAMILY.test(module);
  }

  const script = SCRIPT_RUN.exec(command)?.[1];

  if (script && SCRIPT_EXTENSION.test(script)) {
    return SERVER_NAME.test(basename(script).replace(SCRIPT_EXTENSION, ''));
  }

  if (DOCKER_RUN.test(command)) {
    return true;
  }

  // ps splits a path at a space in a folder's name, so outside a bin folder a path isn't enough.
  const program = script ?? command.split(/\s/)[0];
  const placed = IN_BIN.test(program) || (!script && !program.includes('/'));
  const name = basename(program);

  return placed && (SERVER_NAME.test(name) || SERVER_FAMILY.test(name));
}

// Codex's own helpers: its code-mode host, the node REPL Codex.app ships for it and the computer
// use client it starts as an MCP server.
const CODEX_HELPER = [
  /^\S*\/codex-code-mode-host --listen /,
  /^\/Applications\/Codex\.app\/Contents\/Resources\/cua_node\/bin\/node_repl( |$)/,
  /^\/\S*\/\.codex\/computer-use\/.*\/MacOS\/SkyComputerUseClient computer-history mcp$/,
];

/**
 * Whether a child is part of how the agent runs rather than work it holds: Claude Code's git
 * watcher, an MCP server, or a Codex helper. 2026-12-13: these kept every Codex session and any
 * Claude session with a stdio MCP server from ever closing.
 */
export const isSessionPlumbing = (command) =>
  isClaudeGitWatcher(command) ||
  isMcpServer(command) ||
  CODEX_HELPER.some((shape) => shape.test(command));

// Enough of a transcript's end to find the last user prompt; read a bounded window.
const PROMPT_BYTES = 8 * 1024 * 1024;

/**
 * When the user last prompted the session at `path`: `{ at, known }`, `at` null when the tail
 * holds no prompt. `known` is false, with `why`, when that can't be proven: no transcript, or a
 * tail with no prompt that is all newer than `since`.
 */
export function lastPromptOf(path, since) {
  if (!path) {
    return { at: null, known: false, why: 'no transcript' };
  }

  let size;
  let text;

  try {
    size = statSync(path).size;
    text = readTail(path, Math.max(0, size - PROMPT_BYTES), size).text;
  } catch (e) {
    return { at: null, known: false, why: `transcript unreadable: ${e.message}` };
  }

  const whole = size <= PROMPT_BYTES;
  const stamped = text.split('\n').map(promptStamp).filter(Boolean);
  const prompts = stamped.filter((s) => s.prompt);

  // Nothing with a time on it proves nothing, not even an empty session.
  if (!stamped.length) {
    return { at: null, known: false, why: 'no timestamped lines in its transcript' };
  }

  if (prompts.length) {
    const newest = prompts.reduce((a, b) => (b.at >= a.at ? b : a));

    return { at: newest.at, known: true, from: newest.from };
  }

  const oldest = Math.min(...stamped.map((s) => s.at));

  if (whole || oldest <= since) {
    return { at: null, known: true };
  }

  return { at: null, known: false, why: 'transcript tail too busy to prove quiet' };
}

// A transcript line's time and whether it is a prompt a person typed; null without a time.
function promptStamp(line) {
  let record;

  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }

  const at = Date.parse(record?.timestamp ?? record?.created_at ?? '');

  if (!Number.isFinite(at)) {
    return null;
  }

  const prompt = isPrompt(record, line);

  return { at, prompt, from: prompt ? senderOf(record) : null };
}

// The session a `herd send` came from: its text starts with the <hc from="t…"> wrapper.
const SENT = /^\s*<hc from="([^"]+)"/;

function senderOf(record) {
  const text = record.type === 'user' ? promptText(record) : null;

  return SENT.exec(text ?? '')?.[1] ?? null;
}

// Tools that leave work for a later time in a session that looks idle. A wakeup is pending
// until its delay has passed (with a margin for a late fire); a stop call ends it. Crons,
// triggers and subscriptions outlive the turn, so any one seen counts. A Monitor counts for an
// hour after it starts (its process, if any, is a child and counted there).
const WAKEUP_MARGIN_MS = 10 * 60 * 1000;
const MONITOR_MS = 60 * 60 * 1000;
const LASTING = /^(CronCreate|RemoteTrigger|.*[Ss]ubscribe.*)$/;

/**
 * What a transcript says is still pending: `scheduled` (tool names) and `asks`, whether the last
 * answer ends on a question. Unreadable reads as scheduled work.
 */
export function pendingOf(path, now = Date.now()) {
  let text;

  try {
    const size = statSync(path).size;

    text = readTail(path, Math.max(0, size - PROMPT_BYTES), size).text;
  } catch {
    return { scheduled: ['transcript unreadable'], asks: false };
  }

  return { scheduled: scheduledIn(text, now), asks: lastAnswerAsks(text) };
}

function scheduledIn(text, now) {
  const pending = new Set();
  let wakeup = null;

  for (const { name, input, at } of toolUses(text)) {
    if (name === 'ScheduleWakeup') {
      wakeup = input?.stop ? null : { at, delay: Number(input?.delaySeconds) * 1000 };
    } else if (name === 'Monitor' && now - at < MONITOR_MS) {
      pending.add('Monitor');
    } else if (LASTING.test(name)) {
      pending.add(name);
    }
  }

  // A wakeup with no readable delay is taken as pending.
  const due = wakeup ? wakeup.at + (wakeup.delay || Infinity) + WAKEUP_MARGIN_MS : -Infinity;

  if (now < due) {
    pending.add('ScheduleWakeup');
  }

  return [...pending];
}

// Every tool call in a transcript, in order: `{ name, input, at }`.
function toolUses(text) {
  const uses = [];

  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"')) {
      continue;
    }

    let record;

    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    const at = Date.parse(record?.timestamp ?? '');
    const content = record?.message?.content;

    for (const part of Array.isArray(content) ? content : []) {
      if (part?.type === 'tool_use' && typeof part.name === 'string') {
        uses.push({
          name: part.name,
          input: part.input,
          at: Number.isFinite(at) ? at : Date.now(),
        });
      }
    }
  }

  return uses;
}

function lastAnswerAsks(text) {
  const lines = text.split('\n');

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const words = answerText(lines[i]);

    if (words !== null) {
      return words.trimEnd().endsWith('?');
    }
  }

  return false;
}

// An assistant row's text, or null for any other row or one with no text.
function answerText(line) {
  let record;

  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }

  const content = record?.type === 'assistant' ? record.message?.content : null;
  const parts = Array.isArray(content) ? content.filter((p) => p?.type === 'text') : [];

  return parts.length ? parts.map((p) => p.text ?? '').join('\n') : null;
}

// What Claude Code injects as a user turn, on builds that don't stamp `origin`. Anything else
// starting with "<" may be typed (a paste, a slash command) and counts as a prompt.
const INJECTED = /^<(task-notification|system-reminder|local-command-(stdout|stderr|caveat))>/;

// Claude: a typed user turn (orchestrator-daily's test, minus its blanket "<" exclusion); Codex
// and Antigravity: what search counts as the human's. Counting too much only makes tidy skip.
function isPrompt(record, line) {
  if (record.type !== 'user') {
    return record.type !== 'assistant' && classify(line).role === 'human';
  }

  if (record.isMeta) {
    return false;
  }

  const text = promptText(record);

  if (text === null) {
    return false;
  }

  const kind = record.origin?.kind;

  return kind ? kind === 'human' : !INJECTED.test(text.trimStart());
}

function promptText(record) {
  const content = record.message?.content;

  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content) || content.some((p) => p?.type === 'tool_result')) {
    return null;
  }

  return content
    .filter((p) => p?.type === 'text')
    .map((p) => p.text ?? '')
    .join(' ');
}

// What tidy reads and does; tests swap in fakes so nothing touches the real window.
const TIDY_IO = {
  window: herdrWindow,
  sessions: feed,
  lineage: () => lineageMap(),
  rows: liveRows,
  detail: terminalDetail,
  heldWork: (row, detail) => heldWorkOf(row, detail),
  busyWork: (row, detail) => busyWorkOf(row, detail),
  book: () => openBook(),
  readState: (row, detail, context) => readStateOf(row, detail, context),
  closed: (entry) => recordClosed(entry),
  closedSince: (since) => closedSince(since),
  settled: (entry) => recordSettled(entry),
  settledBook: () => settledBook(),
  idle: () => hidIdleMs(run),
  asks: (row) => (row.program === 'claude' ? pendingOf(row.path).asks : false),
  lastPrompt: (row, since) => lastPromptOf(row.path, since),
  focus: focusedTab,
  inUse: () => protectedLookup(),
  act: herdrDo,
  self: () => process.env.HC_TERMINAL_ID ?? null,
  now: () => Date.now(),
};

// "--stale-days 5" -> 5; the fallback when absent; NaN when present but not a positive number.
function numberOption(argv, name, fallback) {
  const at = argv.indexOf(name);

  if (at < 0) {
    return fallback;
  }

  const n = Number(argv[at + 1]);

  return Number.isFinite(n) && n > 0 ? n : NaN;
}

// Checks that cover the whole run; if one fails nothing is closed or put away. Without the
// lineage map or the caller's own terminal, plan mode still shows the view; --apply stops.
function stopsOf({ inUse, focus, lineage, self, apply, auto }) {
  const stops = [];

  if (apply && lineage === null) {
    stops.push(
      "no lineage map (hook not configured or unreadable), and old tabs aren't closed by name"
    );
  }

  // An unattended run has no terminal of its own to spare; the protect hook still guards the one in use.
  if (apply && !self && !auto) {
    stops.push("can't tell which terminal this is (HC_TERMINAL_ID unset)");
  }

  if (!inUse.ok) {
    stops.push(`can't tell which sessions are in use (${inUse.why})`);
  }

  if (!focus.ok) {
    stops.push(`can't tell which tab is on screen (${focus.why})`);
  }

  return stops;
}

// What tidy needs to know about one row before planning. Only old sessions get the costly reads.
function withFacts(row, io, { focus, since, book, now, idleMs }) {
  if (!isAgent(row)) {
    return row;
  }

  let detail = null;

  try {
    detail = io.detail(row.address);
  } catch {
    // Left null: pinned reads as unknown and a candidate is skipped.
  }

  const labels = detail?.labels;
  const pinned = labels && typeof labels === 'object' ? Boolean(labels['herdr.pinned']) : null;
  const facts = { ...row, pinned, focused: focus.ok && row.tabId === focus.tab };

  if (isExited(row)) {
    return facts;
  }

  if (!row.superseded) {
    return finishedFacts(facts, detail, io, { since, book, now, idleMs });
  }

  facts.prompt = io.lastPrompt(row, since);

  if (row.holding) {
    facts.heldWork = detail ? io.heldWork(row, detail) : "can't read its terminal";
  }

  return facts;
}

// A finished current session's read state, and once it has been read long enough, its last
// prompt and whatever it still runs. Working or needs-you sessions are left as they are.
function finishedFacts(facts, detail, io, { since, book, now, idleMs }) {
  const finished = facts.status === 'done' || facts.status === 'idle';

  if (!finished || !io.readState || !book || !detail) {
    return facts;
  }

  facts.readState = io.readState(facts, detail, { book, now, idleMs });
  facts.cwd = detail.cwd ?? null;

  const due = facts.readState.read && now - facts.readState.since >= READ_GRACE_MS;

  if (due) {
    facts.prompt = io.lastPrompt(facts, since);
    facts.busyWork = io.busyWork(facts, detail);
    facts.asks = io.asks ? io.asks(facts) : null;

    if (facts.holding) {
      facts.heldWork = io.heldWork(facts, detail);
    }
  }

  return facts;
}

/**
 * `herd tidy`: the plan as text (or `--json`), and whether a check stopped it or an applied step
 * failed. Every old session is looked at (pin, focus, recent prompt, held work) before planning.
 */
export function tidyReport(argv, io = TIDY_IO) {
  const f = flags(argv);
  const staleDays = numberOption(argv, '--stale-days', 3);

  const away = f.has('--away');
  const auto = f.has('--auto');
  const apply = f.has('--apply') || auto;
  const named = namedAddresses(argv);
  const settleHours = numberOption(argv, '--settle-hours', null);

  // Unattended runs never take a list someone read back; settle-first is theirs (or a preview).
  const autoMisused = auto && (away || f.has('--apply') || named.length > 0);
  const settleMisused = settleHours !== null && (away || f.has('--apply'));

  if (Number.isNaN(staleDays) || Number.isNaN(settleHours) || autoMisused || settleMisused) {
    return { text: TIDY_USAGE, failed: true };
  }

  const lineage = io.lineage();
  const now = io.now();
  const self = io.self();
  const inUse = io.inUse();
  const focus = io.focus();
  const stop = stopsOf({ inUse, focus, lineage, self, apply, auto });
  const ledger = settleHours === null ? { ok: true, log: new Map() } : settledLogOf(io);

  if (!ledger.ok) {
    stop.push(ledger.why);
  }

  const rows = io.rows(io.window(), io.sessions(), lineage);
  const backend =
    io.backend ??
    (rows.length && rows.every((r) => String(r.address ?? '').startsWith('rex:'))
      ? 'rex'
      : 'herdr');
  const only = named.length ? (backend === 'herdr' ? named.map(stripHcPrefix) : named) : null;
  const book = bookOf(io);
  const idleMs = io.idle ? io.idle() : null;
  const facts = { focus, since: now - RECENT_PROMPT_MS, book, now, idleMs };
  const checked = rows.map((r) => withFacts(r, io, facts));

  let report = tidyPlan(checked, {
    lineage,
    away,
    self,
    inUse: inUse.ids ?? null,
    stop,
    staleDays,
    now,
    only,
    backend,
    auto,
    readByName: apply && !auto && !only,
    budget: auto ? hourlyBudget(io, now) : Infinity,
    settleMs: settleHours === null ? null : settleHours * 60 * 60 * 1000,
    settledLog: ledger.log ?? new Map(),
  });

  if (lineage === null && !apply) {
    report.warnings = [
      'no lineage map (hook not configured or unreadable): old tabs by name only, ' +
        'and --apply will refuse',
    ];
  }

  if (apply) {
    report = withOutcomes(report, applySteps(report.steps, checked, io, { lineage, book }));
    logNoticed(report.noticed, io);
  }

  const counts = tidyCounts(report);
  const missed = counts.failed + counts.changed + report.notActed.length;
  const failed = missed > 0 || stop.length > 0;

  if (f.has('--json')) {
    const { steps, ...shown } = report;
    const out = { applied: apply, lineageRead: lineage !== null, ...shown, counts };

    return { text: JSON.stringify(out, null, 2), failed };
  }

  return { text: tidyLines(report, { applied: apply, now, backend }).join('\n'), failed };
}

const TIDY_USAGE =
  'usage: herd tidy [--apply [ids…]] [--away] [--stale-days N] [--json]\n' +
  '       herd tidy --auto [--settle-hours N] [--every MINUTES] [--json]';

// Flags that take the next argument as their value.
const VALUED = ['--stale-days', '--every', '--settle-hours'];

// The settle ledger. Unreadable, it stops the run: an empty ledger would take every tab tidy
// settled for one settled by hand, and every one it brought back for a fresh candidate.
function settledLogOf(io) {
  if (!io.settledBook) {
    return { ok: true, log: new Map() };
  }

  try {
    return { ok: true, log: io.settledBook() };
  } catch (e) {
    return { ok: false, why: `can't read settled.jsonl (${e.message})` };
  }
}

// Settled tabs tidy first saw put away by hand: their clock starts now.
function logNoticed(noticed, io) {
  for (const row of noticed ?? []) {
    logSettled(row, io, 'seen settled');
  }
}

// Addresses after `herd tidy`, without flags or their values.
function namedAddresses(argv) {
  const values = new Set(VALUED.map((name) => argv.indexOf(name) + 1).filter((i) => i > 0));

  return argv.filter((a, i) => !a.startsWith('--') && !values.has(i));
}

/**
 * Carries out tidy's steps in order, each only after reading the window again: a candidate whose
 * tab, panes, status, foreground, focus or last prompt changed since the plan is left, with why.
 * A failed step is recorded and the rest still run.
 */
function applySteps(steps, planned, io, { lineage, book }) {
  return steps.map((s) => {
    const changed = recheck(s, planned, io, { lineage, book });

    if (changed) {
      return { error: null, changed };
    }

    try {
      io.act(s.command, s.args);
    } catch (e) {
      return { error: e.stderr?.toString().trim() || e.message };
    }

    for (const address of s.addresses) {
      const row = planned.find((r) => r.address === address);

      if (s.command === 'tab.settle') {
        logSettled(row, io, 'settled');
      } else {
        logClosed(row, io);
      }
    }

    return { error: null };
  });
}

// The ledger of what tidy closed, so a closed session can be found and resumed. A failed write
// is reported on stderr; the tab is already gone.
function logClosed(row, io) {
  if (!row || !io.closed) {
    return;
  }

  try {
    io.closed({
      at: io.now(),
      address: row.address,
      session: row.session,
      program: row.program,
      path: row.path,
      space: row.space,
      tab: row.tab,
      cwd: row.cwd ?? null,
      why: row.superseded ? 'replaced' : 'finished and read',
      readHow: row.readState?.how ?? null,
      resume: resumeCommand(row),
    });
  } catch (e) {
    process.stderr.write(`herd: closed ${row.address} but couldn't log it (${e.message})\n`);
  }
}

// The ledger of tabs tidy settled (or saw settled), so a later run knows how long each has been.
function logSettled(row, io, how) {
  if (!row || !io.settled) {
    return;
  }

  try {
    io.settled({
      at: io.now(),
      how,
      tabId: row.tabId,
      address: row.address,
      session: row.session ?? null,
      space: row.space,
      tab: row.tab,
    });
  } catch (e) {
    process.stderr.write(`herd: ${how} ${row.address} but couldn't log it (${e.message})\n`);
  }
}

/** The most sessions unattended runs close in any hour, counted from closed.jsonl. */
export const HOURLY_MAX = 24;

// How many more closes this hour allows; none when the ledger can't be read.
function hourlyBudget(io, now) {
  if (!io.closedSince) {
    return 0;
  }

  try {
    return Math.max(0, HOURLY_MAX - io.closedSince(now - 60 * 60 * 1000));
  } catch {
    return 0;
  }
}

// How to bring a closed session back.
function resumeCommand(row) {
  if (!row.session) {
    return null;
  }

  const resume = { claude: 'claude --resume', codex: 'codex resume' }[row.program];

  return resume ? `${resume} ${row.session}` : null;
}

// The read book, or null when it can't be read: no session then counts as read.
function bookOf(io) {
  if (!io.book) {
    return null;
  }

  try {
    return io.book();
  } catch {
    return null;
  }
}

function recheck(step, planned, io, { lineage, book }) {
  let rows;
  let focus;

  try {
    rows = io.rows(io.window(), io.sessions(), lineage);
    focus = io.focus();
  } catch (e) {
    return `can't read the window again (${e.stderr?.toString().trim() || e.message})`;
  }

  const now = io.now();

  for (const address of step.addresses) {
    const before = planned.find((r) => r.address === address);
    const after = rows.find((r) => r.address === address);
    const prompt = after ? io.lastPrompt(after, now - RECENT_PROMPT_MS) : null;
    const context = { rowsBefore: planned, rowsAfter: rows, focus, prompt, now };
    const why = recheckRefusal(before, after, context) ?? stillRead(before, after, io, book);

    if (why) {
      return `${address} ${why}`;
    }
  }

  return null;
}

// A finished session closes only if it is still all read now: a new turn since the plan stops it.
function stillRead(before, after, io, book) {
  if (before.superseded) {
    return null;
  }

  let detail = null;

  try {
    detail = io.detail(after.address);
  } catch {
    // Left null: refused below.
  }

  if (!detail) {
    return "can't read its terminal again";
  }

  const state = io.readState(after, detail, { book, now: io.now(), idleMs: null });

  if (!state.read) {
    return state.why;
  }

  const busy = io.busyWork(after, detail);

  return busy ? `still running work (${busy})` : null;
}

export function tidy(argv) {
  if (argv.includes('--every')) {
    return tidyEvery(argv);
  }

  const { text, failed } = tidyReport(argv);

  if (failed) {
    process.exitCode = 1;
  }

  return text;
}

// An unattended run's log entry: what it closed or failed on, and its summary line. Skips stay
// out; `herd tidy` shows them on demand.
export function autoLogLines(text, status = 0) {
  const acted = /->\s+(closed|settled|put away|failed|not done)|^stopped:|^tidy --auto:|^skips:/;
  const lines = text.split('\n').filter((line) => acted.test(line.trim()));

  // A missing backend fails before there is a plan. The CLI prints the reason on stdout.
  if (status !== 0 && !lines.length) {
    return [printable(text.trim().split('\n')[0]) || 'tidy failed before reporting a result'];
  }

  return lines;
}

/**
 * `herd tidy --auto --every N`: an unattended run every N minutes, each in a fresh process so a
 * changed hook config or a crash in one run never carries into the next. Runs until killed;
 * meant to be served by launchd, not a session's shell.
 */
async function tidyEvery(argv) {
  const minutes = numberOption(argv, '--every', NaN);
  const inRange = minutes >= 1 && minutes <= 1440;

  if (!argv.includes('--auto') || !inRange || argv.includes('--json')) {
    process.exitCode = 2;

    return TIDY_USAGE;
  }

  const once = argv.filter((a, i) => a !== '--every' && argv[i - 1] !== '--every');
  const herd = fileURLToPath(new URL('./herd.mjs', import.meta.url));

  const interval = minutes * 60 * 1000;
  let last = null;

  for (;;) {
    // The first run, or one after a sleep (the read clocks ran on), looks; the next one closes.
    const woke = last === null || Date.now() - last > 2 * interval;
    const args = woke ? once.filter((a) => a !== '--auto') : once;

    last = Date.now();

    const run = spawnSync(process.execPath, [herd, '--backend', 'herdr', 'tidy', ...args], {
      encoding: 'utf8',
      timeout: 5 * 60 * 1000,
    });
    const stamp = new Date().toISOString();
    const lines = autoLogLines(run.stdout ?? '', run.status);
    const trouble = run.error?.message ?? run.stderr?.trim();

    const fallback = woke
      ? 'tidy: looked only (first run, or after a gap)'
      : 'tidy --auto: no summary';

    for (const line of lines.length ? lines : [fallback]) {
      process.stdout.write(`${stamp} ${line}\n`);
    }

    if (trouble) {
      process.stdout.write(`${stamp} stderr: ${printable(trouble).split('\n').join(' | ')}\n`);
    }

    await delay(interval);
  }
}
