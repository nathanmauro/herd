import { parseSendArgs, SEND_USAGE } from './send-args.mjs';
import { stripHcPrefix } from './backend.mjs';
import { getTerminal, matchesTerminal } from './backends/herdr.mjs';
// A terminal can accept a paste even when its foreground program leaves it in the composer.
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  claudeRoots,
  programOf,
  hcGet,
  readTail,
  sessionOf,
  transcriptOf,
} from './transcripts/transcript.mjs';
import {
  hashOf,
  holdUnlessCancelled,
  isDelivering,
  mark as markSend,
  receiptIn,
  record,
  sends,
  untypedBy,
} from './outbox.mjs';
import { ensureDrainer } from './held.mjs';
import { relaunchEnv, relaunchFlags } from './snapshot.mjs';

const RECEIPT_MS = 2500;

// A resumed agent loads its history before it reads the first prompt.
const RESUME_RECEIPT_MS = 20000;
const MAX_APPEND = 1024 * 1024;

/** Honors HERD_TEST_RECEIPT_MS (including '0') in tests; falls back to `fallback` otherwise. */
export function receiptWaitMs(fallback) {
  const raw = process.env.HERD_TEST_RECEIPT_MS;

  if (raw === undefined || raw === '') {
    return fallback;
  }

  const n = Number(raw);

  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function localSession(address, detail) {
  // A remote PID can belong to an unrelated agent here.
  if (address.includes('/')) {
    return null;
  }

  const program = programOf(detail?.foreground, detail);

  if (!program || !detail?.foreground?.pid) {
    return null;
  }

  // The display resolver can fall back to a terminal's cached Claude pointer. Receipts need
  // exactly one current pid record. A Codex fork's argv can likewise name its parent.
  const { pid, argv } = detail.foreground;

  if (program === 'claude') {
    const records = claudeRoots().filter((root) =>
      existsSync(join(root, 'sessions', pid + '.json'))
    );

    if (records.length !== 1) {
      return null;
    }
  }

  const session = sessionOf(address, detail);

  if (program === 'codex' && argv?.includes('fork') && argv.includes(session?.id)) {
    return null;
  }

  return session?.program === program ? session : null;
}

// Start at EOF before sending. A repeated prompt in earlier history is never a receipt.
export function bookmark(session) {
  if (!session) {
    return null;
  }

  const path = transcriptOf(session);
  const file = path && statSync(path, { throwIfNoEntry: false });

  return file ? { path, file, offset: file.size } : null;
}

// The best receipt the transcript shows within `ms`: kind 'accepted' (a user turn) or 'queued'
// (Claude enqueued it mid-turn), with the row's key; or null.
export async function sawReceipt(mark, program, text, since, ms = receiptWaitMs(RECEIPT_MS)) {
  if (!mark) {
    return null;
  }

  const until = performance.now() + ms;
  let best = null;

  do {
    const file = statSync(mark.path, { throwIfNoEntry: false });

    if (
      !file ||
      file.dev !== mark.file.dev ||
      file.ino !== mark.file.ino ||
      file.size < mark.offset ||
      file.size - mark.offset > MAX_APPEND
    ) {
      return best;
    }

    if (file.size > mark.offset) {
      const appended = readTail(mark.path, mark.offset, file.size);
      const found = receiptIn(appended.text.split('\n'), { text, since, program, timeless: true });

      if (found?.kind === 'accepted') {
        return found;
      }

      best = best ?? found ?? null;
      mark.offset = appended.next;
    }

    if (performance.now() >= until) {
      break;
    }

    await delay(150);
  } while (performance.now() < until);

  return best;
}

const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const RULE = /^\s*─{5,}/;
// Claude Code puts a non-breaking space (\u00a0) after ❯ in real terminal output.
const MARK = /^\s*❯[\s\u00a0]?/;
// Claude Code shows a long or multi-line paste as one placeholder; K counts line ends.
const PASTE_PLACEHOLDER = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;
const PASTE_EDGE_CHARS = 24;
// "@name" closing the rule above the composer: a teammate or a named agent owns it.
const RULE_AGENT = /─\s+@([^\s─]+)\s+─+\s*$/;
const RULE_LABEL = /─\s+([^─]+?)\s+─+\s*$/;
// Dim placeholder of an empty composer an agent owns (`Message @general-purpose…`).
const PLACEHOLDER_AGENT = /^Message @(.+?)…$/;
// Footer agent list below the bottom rule when viewing another agent (survives drafts).
const UNSELECTED_MAIN = /^\s*(?:❯\s+)?◯\s+main\s*$/;
const SELECTED_AGENT = /^\s*(?:❯\s+)?⏺\s+(\S+)/;

export const stripAnsi = (line) => String(line ?? '').replace(ANSI_CSI, '');

/**
 * Normalizes a Rex VT screen capture for `composerBox`: expands `CSI n C` cursor-forward gaps
 * into spaces (so "two words" doesn't collapse into "twowords") and strips non-SGR escapes while
 * keeping SGR color/dim codes and line endings intact.
 */
export function vtScreen(content) {
  return String(content ?? '')
    .replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Number(n || 1)))
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[<=>?][0-9;]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\x1b[=>78]/g, '');
}

// Track SGR dim (2 on, 0/22 off), skipping 38/48/58 color parameter payloads whole.
function applySgr(params, dim) {
  const list = params === '' ? ['0'] : params.split(';');

  for (let k = 0; k < list.length; k++) {
    const p = list[k];

    if (p === '38' || p === '48' || p === '58') {
      k += list[k + 1] === '2' ? 4 : list[k + 1] === '5' ? 2 : 0;
    } else if (p === '0' || p === '22') {
      dim = false;
    } else if (p === '2') {
      dim = true;
    }
  }

  return dim;
}

function visibleChars(rawLine, skip) {
  const out = [];
  let dim = false;
  let seen = 0;
  let i = 0;

  while (i < rawLine.length) {
    const m = rawLine.slice(i).match(/^\x1b\[([0-9;?]*)[ -/]*([@-~])/);

    if (m) {
      if (m[2] === 'm') {
        dim = applySgr(m[1], dim);
      }

      i += m[0].length;
      continue;
    }

    const ch = rawLine[i++];

    if (ch === '\r') {
      continue;
    }

    if (seen++ >= skip) {
      out.push({ ch, dim });
    }
  }

  return out;
}

function rawLinesOf(screen) {
  if (Array.isArray(screen)) {
    return screen.map((l) => String(l ?? ''));
  }

  return String(screen ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
}

/**
 * Parses Claude Code's composer (between the last two rule lines, starting with `❯`).
 * On ANSI/VT input, single-line dim-only content (Claude's hints, prompt suggestions, and
 * `Message @…` placeholders) yields `hint: true, empty: true, text: ''` while keeping `rawText`.
 */
export function composerBox(screen) {
  const raw = rawLinesOf(screen);
  const plain = raw.map(stripAnsi);
  const rules = plain.flatMap((line, i) => (RULE.test(line) ? [i] : []));

  if (rules.length < 2) {
    return {
      found: false,
      text: '',
      rawText: '',
      empty: false,
      hint: false,
      singleLine: false,
      top: -1,
      bottom: -1,
      plain,
    };
  }

  const top = rules.at(-2);
  const bottom = rules.at(-1);
  const block = plain.slice(top + 1, bottom);

  if (!block.length || !MARK.test(block[0])) {
    return {
      found: false,
      text: '',
      rawText: '',
      empty: false,
      hint: false,
      singleLine: false,
      top,
      bottom,
      plain,
    };
  }

  const first = block[0].replace(MARK, '');
  const rest = block.slice(1);
  const lines = [first, ...rest].map((l) => l.replace(/\s+$/, ''));

  while (lines.length && !lines.at(-1).trim()) {
    lines.pop();
  }

  const rawText = lines.join(' ').replace(/\s+/g, ' ').trim();
  const singleLine = rest.every((l) => !l.trim());

  if (!rawText) {
    return {
      found: true,
      text: '',
      rawText: '',
      empty: true,
      hint: false,
      singleLine: true,
      top,
      bottom,
      plain,
    };
  }

  const markLen = block[0].length - first.length;
  const chars = visibleChars(raw[top + 1], markLen).filter((c) => c.ch.trim());
  const hint = chars.length > 0 && chars.every((c) => c.dim) && singleLine;

  return {
    found: true,
    text: hint ? '' : rawText,
    rawText,
    empty: hint,
    hint,
    singleLine,
    top,
    bottom,
    plain,
  };
}

/**
 * True when Claude's composer holds `typed` and nothing else: whitespace-stripped prefix/suffix
 * and length match, or Claude's `[Pasted text #N +K lines]` placeholder with `K` equal to the
 * paste's line-end count.
 */
export function holdsPaste(shown, typed) {
  const said = String(shown ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const placeholder = PASTE_PLACEHOLDER.exec(said);

  if (placeholder) {
    const lineEnds = String(typed ?? '').match(/\r\n|\r|\n/g)?.length ?? 0;

    return Number(placeholder[1] ?? 0) === lineEnds;
  }

  const have = said.replace(/\s+/g, '');
  const want = String(typed ?? '').replace(/\s+/g, '');
  const edge = Math.min(PASTE_EDGE_CHARS, want.length);

  return (
    have.length > 0 === want.length > 0 &&
    have.length <= want.length &&
    have.startsWith(want.slice(0, edge)) &&
    have.endsWith(want.slice(want.length - edge))
  );
}

// hc read strips styling, so even an exact match here can be Claude's dim prompt suggestion.
function showsInput(address, text, run) {
  const screen = JSON.parse(run('hc', ['read', '--json', '--lines', '0', '--', address], 2000));

  return inputShows(screen.text.split(/\r?\n/), text);
}

/** Whether Claude's input box (between the last two rules) shows `text` or its paste placeholder. */
export function inputShows(lines, text) {
  const box = composerBox(lines);

  return box.found && Boolean(box.rawText) && holdsPaste(box.rawText, text);
}

// Claude Code's agent view can leave the input addressed to a teammate or unnamed background agent:
// a paste goes to that worker's queue, not the lead/main session.
export function composerAgentTarget(address, run) {
  const screen = JSON.parse(run('hc', ['read', '--json', '--lines', '0', '--', address], 2000));

  return composerAgentOf(screen.text.split(/\r?\n/));
}

/**
 * The non-main agent Claude Code's composer is addressed to (`{ name, kind }`), or null:
 *   1. `@name` on the top rule (`kind: 'teammate'`; survives drafts)
 *   2. Single-line `Message @<type>…` placeholder (`kind: 'agent'`; requires dim when `ansi: true`)
 *   3. Footer list below the bottom rule showing unselected `◯ main` + selected `⏺ <agent>`
 *      (`kind: 'agent'`; catches unnamed background agents even when a draft hides the placeholder)
 */
export function composerAgentOf(screen, { ansi = false } = {}) {
  const box = composerBox(screen);

  if (box.top < 0 || box.bottom < 0) {
    return null;
  }

  const above = box.plain[box.top];
  const labeled = above.match(RULE_AGENT)?.[1];

  if (labeled) {
    return { name: labeled, kind: 'teammate' };
  }

  if (box.found && box.singleLine && (!ansi || box.hint)) {
    const placeholder = box.rawText.match(PLACEHOLDER_AGENT)?.[1];

    if (placeholder) {
      return { name: placeholder, kind: 'agent' };
    }
  }

  const below = box.plain.slice(box.bottom + 1);

  if (below.some((line) => UNSELECTED_MAIN.test(line))) {
    const selected = below
      .map((line) => line.match(SELECTED_AGENT)?.[1])
      .find((name) => name && name !== 'main');
    const ruleLabel = above.match(RULE_LABEL)?.[1]?.trim().replace(/^@/, '');

    return { name: selected || ruleLabel || 'background-agent', kind: 'agent' };
  }

  return null;
}

/** Name of the teammate or background agent Claude's composer is addressed to, or null. */
export function teammateOf(lines, options) {
  return composerAgentOf(lines, options)?.name ?? null;
}

/** Human-readable refusal message when Claude's composer targets a teammate or background agent. */
export function agentViewRefusal(address, agent, backend = 'herdr') {
  const cmd = backend && backend !== 'herdr' ? `herd --backend ${backend}` : 'herd';

  if (agent.kind === 'teammate') {
    return (
      `refused: ${address}'s input is addressed to teammate @${agent.name}, not the lead. ` +
      'Switch that pane back to main (the agent list under the input) and send again, or use ' +
      `${cmd} send --lead.`
    );
  }

  return (
    `refused: ${address}'s input is addressed to background agent @${agent.name}, not the main ` +
    'session. Switch that pane back to main (the agent list under the input) and send again, or ' +
    `use ${cmd} send --lead.`
  );
}

function screenLines(address, run) {
  const screen = JSON.parse(run('hc', ['read', '--json', '--lines', '0', '--', address], 2000));

  return screen.text.split(/\r?\n/);
}

export const cursorOnMain = (lines) =>
  lines.some((line) => /^\s*❯\s+[◯⏺]\s+main\s*$/.test(stripAnsi(line)));
export const cursorInList = (lines) =>
  lines.some((line) => /^\s*❯\s+[◯⏺]\s+\S/.test(stripAnsi(line)));

// The agent list under the composer: ↓ (empty input) focuses it, ↑/↓ move, Enter views the row,
// Esc returns to the composer.
async function viewMain(address, run) {
  const pause = Math.min(400, receiptWaitMs(400));

  const press = async (key) => {
    run('hc', ['keys', '--', address, key], 5000);

    if (pause > 0) {
      await delay(pause);
    }

    return screenLines(address, run);
  };

  let lines = screenLines(address, run);

  for (let i = 0; i < 3 && !cursorInList(lines); i++) {
    lines = await press('down');
  }

  for (let i = 0; i < 40 && cursorInList(lines) && !cursorOnMain(lines); i++) {
    lines = await press('up');
  }

  if (!cursorOnMain(lines)) {
    if (cursorInList(lines)) {
      await press('esc');
    }

    return false;
  }

  await press('enter');
  await press('esc');

  return composerAgentTarget(address, run) === null;
}

function transportError(error) {
  if (error.code === 'ETIMEDOUT' || error.status === 124) {
    return 'hc timed out';
  }

  return error.stderr?.toString().trim() || error.code || 'hc failed';
}

const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'nu', 'tcsh', 'ksh']);

// The resume line an agent prints as it exits, newest on screen wins.
// Each agent repeats its launch flags in the line: "claude --model x --resume <id>".
const RESUME_LINES = [
  {
    program: 'claude',
    re: /\bclaude\b[^\n]*?--resume[ =]([0-9a-f-]{36})/g,
    args: (id) => ['--resume', id],
  },
  {
    program: 'agy',
    re: /\bagy\b[^\n]*?--conversation[ =]([0-9a-f-]{36})/g,
    args: (id) => [`--conversation=${id}`],
  },
  {
    program: 'codex',
    re: /\bcodex\b[^\n]*?\bresume ([0-9a-f-]{36})/g,
    args: (id) => ['resume', id],
  },
];

function shellOf(detail) {
  const argv0 = detail?.foreground?.argv?.[0];
  const name = typeof argv0 === 'string' ? basename(argv0).replace(/^-/, '') : '';

  return SHELLS.has(name) ? name : null;
}

export function resumeOnScreen(lines) {
  let best = null;

  lines.forEach((line, row) => {
    for (const kind of RESUME_LINES) {
      for (const hit of line.matchAll(kind.re)) {
        if (!best || row >= best.row) {
          best = { program: kind.program, id: hit[1], line: hit[0], args: kind.args(hit[1]), row };
        }
      }
    }
  });

  return best;
}

// A pane whose agent has exited shows a bare shell: anything typed there is a shell command, and
// hc's <hc from=…> envelope makes zsh throw "parse error". Null when an agent (or something
// other than a shell) is in front.
export function agentAbsent(address, detail, run) {
  // A terminal whose program ended normally is finished, not handed to a shell.
  const ended = detail?.state && detail.state !== 'live';
  const shell = ended ? 'finished terminal' : shellOf(detail);

  if (!shell) {
    return null;
  }

  // A resume line on another machine must not launch a local agent.
  if (address.includes('/')) {
    return { shell, resume: null };
  }

  let lines = [];

  try {
    lines = screenLines(address, run);
  } catch {
    // An unreadable screen still leaves a shell in front.
  }

  return { shell, resume: resumeOnScreen(lines) };
}

// The flags the pane first launched its agent with, minus its prompt, session id and any old
// resume target, so a relaunch keeps --dangerously-skip-permissions, --model and the like.
const launchFlags = (detail, program) => relaunchFlags(detail?.argv ?? [], program);

// With the launch's account settings (CLAUDE_CONFIG_DIR and the like) so the resume finds it.
function resumeArgv(detail, resume) {
  const flags = launchFlags(detail, resume.program);
  const env = relaunchEnv(detail?.argv ?? [], resume.program);
  const argv =
    resume.program === 'codex'
      ? ['codex', ...resume.args, ...flags]
      : [resume.program, ...flags, ...resume.args];

  return env.length ? ['env', ...env, ...argv] : argv;
}

export function refusedText(address, absent) {
  const last = absent.resume
    ? `Its agent left: ${absent.resume.line}. Run herd send --resume ${address} <text> to ` +
      'relaunch it (a new tab beside it) with this message as its first prompt.'
    : 'No resume command is on its screen; start the work in a new tab instead.';

  return `refused: ${address} has no agent running (${absent.shell.includes(' ') ? absent.shell : 'bare ' + absent.shell}); nothing was typed. ${last}`;
}

const senderOf = () => ({
  terminal: process.env.HC_TERMINAL_ID ?? null,
  session: process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CODEX_THREAD_ID ?? null,
});

const programName = (program) => (program === 'agy' ? 'antigravity' : program);

function refuse(base, reason, extra = {}) {
  const id = record({ ...base, ...extra, refused: true });

  markSend(id, 'failed', reason);
  process.exitCode = 1;

  return id;
}

// A Herdr tab's session comes back as a new tab in its space, added behind the shown one.
function openTab({ space, folder, argv, name, text }, run) {
  const spec = { space, folder, argv, task: text, focus: false, ...(name ? { name } : {}) };

  return run('herdr-app', ['do', 'tab.new', JSON.stringify(spec)], 30000);
}

// A bare hc terminal (no Herdr tab) comes back as one, with the message as the agent's prompt.
function openTerminal({ folder, argv, program, text }, run) {
  const prompt = program === 'agy' ? ['-i', text] : [text];
  const args = ['run', '--bg', '--json', '--keep', '--no-parent', '--cwd', folder, '--', ...argv];

  return run('hc', [...args, ...prompt], 30000);
}

// Relaunch the exited agent with the message as its first prompt (a Herdr tab's session in a
// new tab behind the shown one, a bare hc terminal's in a new terminal), then look for the turn.
async function relaunch(address, detail, absent, base, run) {
  const { resume } = absent;
  const program = programName(resume.program);
  const folder = detail?.foreground?.cwd || detail?.cwd || '';
  const session = { id: resume.id, cwd: folder, program };
  let mark = null;

  try {
    mark = bookmark(session);
  } catch {
    // A missing transcript leaves the verifier its global search.
  }

  const where = detail?.labels?.where ?? '';
  const name = where.includes(': ') ? where.slice(where.indexOf(': ') + 2) : undefined;
  const argv = resumeArgv(detail, resume);
  const id = record({
    ...base,
    via: 'resume',
    replaces: address,
    program,
    session: resume.id,
    argv,
    transcript: mark?.path ?? null,
    offset: mark?.offset ?? 0,
    ino: mark?.file?.ino ?? null,
  });

  const space = detail?.labels?.['herdr.space'];
  const since = Date.now();
  let out;

  try {
    out = space
      ? openTab({ space, folder, argv, name, text: base.text }, run)
      : openTerminal({ folder, argv, program: resume.program, text: base.text }, run);
  } catch (e) {
    markSend(id, 'failed', `tab.new failed: ${transportError(e)}`);
    process.exitCode = 1;

    return `${address}: could not open a tab to resume ${resume.id} (${transportError(e)}) [${id}]`;
  }

  const opened = String(out).match(/"(?:terminal|address)"\s*:\s*"([^"]+)"/)?.[1] ?? null;

  if (opened) {
    markSend(id, 'sent', `resumed as ${opened}`, { target: opened });
  }

  const seen = await sawReceipt(mark, program, base.text, since, receiptWaitMs(RESUME_RECEIPT_MS));
  const tab = opened ? ` in ${opened}` : ' in a new tab';

  if (seen?.kind === 'accepted') {
    markSend(id, 'accepted', 'first user turn of the resumed session', { receipt: seen.key });

    return `accepted: resumed ${resume.program} ${resume.id}${tab} with the message as its first prompt [${id}]`;
  }

  return (
    `${address}: resumed ${resume.program} ${resume.id}${tab}; the message is its first prompt, ` +
    `acceptance unconfirmed so far. herd sends --unconfirmed follows it [${id}]`
  );
}

// Screen evidence that the target holds the message in a queue rather than having dropped it.
function queuedOnScreen(address, run, program) {
  if (program !== 'antigravity') {
    return false;
  }

  try {
    return screenLines(address, run).some((line) => /queued message/i.test(line));
  } catch {
    return false;
  }
}

export async function send(argv, run) {
  const parsed = parseSendArgs(argv);
  const { lead, resume: resumeAsked, force, expectSession, address: target, text, error } = parsed;

  if (error) {
    process.exitCode = 1;

    return error;
  }

  if (!target || !text) {
    process.exitCode = 2;

    return SEND_USAGE;
  }

  const address = stripHcPrefix(target);
  const base = {
    from: senderOf(),
    target: address,
    text,
    // On every record of this send: the drainer and `herd resend` check it again.
    ...(expectSession ? { expected: expectSession } : {}),
  };

  if (process.env.HERD_RESEND_OF) {
    base.resendOf = process.env.HERD_RESEND_OF;
  }

  if (address === process.env.HC_TERMINAL_ID) {
    const id = refuse(base, "refused: that's this session");

    return `refused: that's this session [${id}]`;
  }

  // A name can resolve to another tab between get and send. Require the address from ls.
  let detail;

  try {
    const result = getTerminal(address);

    if (!result.ok || !matchesTerminal(address, result.detail)) {
      throw new Error('use an exact terminal address from herd ls --fresh');
    }

    detail = result.detail;
  } catch (e) {
    const reason = `refused: cannot verify ${address} (${e.message}); nothing was typed`;
    const id = refuse(base, reason);

    return `${reason} [${id}]`;
  }

  // Checked here, against the pid in front now, not in the caller's older listing. A pane with
  // no agent or no readable session fails it too: it cannot be shown to hold that session.
  if (expectSession) {
    let live = null;

    try {
      live = detail ? localSession(address, detail) : null;
    } catch {
      // Unreadable: not the expected session.
    }

    if (live?.id !== expectSession) {
      const held = live?.id ? `session ${live.id.slice(0, 8)}` : 'no session herd can read';
      const reason = `refused: ${address} holds ${held}, not ${expectSession}; nothing was typed`;
      const id = refuse(base, reason, { session: live?.id ?? null });

      process.exitCode = 1;

      return `${reason} [${id}]`;
    }
  }

  const absent = detail ? agentAbsent(address, detail, run) : null;

  if (absent && resumeAsked && absent.resume) {
    return relaunch(address, detail, absent, base, run);
  }

  if (absent) {
    const reason = refusedText(address, absent);
    const id = refuse(base, reason, { program: null, resumable: absent.resume?.line ?? null });

    return `${reason} [${id}]`;
  }

  if (resumeAsked) {
    process.stdout.write(`note: ${address} has an agent running; --resume ignored.\n`);
  }

  let session;
  let mark;

  try {
    session = localSession(address, detail);
    mark = bookmark(session);
  } catch {
    // Missing or unreadable history still permits a transport-only send.
  }

  const fields = {
    ...base,
    program: session?.program ?? programOf(detail?.foreground, detail),
    session: session?.id ?? null,
    transcript: mark?.path ?? null,
    offset: mark?.offset ?? 0,
    ino: mark?.file?.ino ?? null,
    busy: detail?.status?.state === 'working',
  };

  if (session?.program === 'claude' || !session) {
    let agent = null;

    try {
      agent = composerAgentTarget(address, run);
    } catch {
      // An unreadable screen proves nothing about the target; send as before.
    }

    if (agent && lead) {
      try {
        agent = (await viewMain(address, run)) ? null : agent;
      } catch {
        // Still addressed to the agent: refused below.
      }
    }

    if (agent) {
      const reason = agentViewRefusal(address, agent, 'herdr');
      const id = refuse(fields, reason);

      return `${reason} [${id}]`;
    }
  }

  // A second copy can race the drainer even after the dialog closes.
  const twin = heldTwin(fields);

  if (twin) {
    if (twin.state !== 'held') {
      return `${twin.id} is already being delivered to ${address}. Nothing new was sent.`;
    }

    ensureDrainer();

    return (
      `held: ${address} already holds this message as ${twin.id}, waiting for its dialog to ` +
      'close; nothing new was logged.'
    );
  }

  // Written before anything is typed: a crash from here on still leaves a send to verify.
  const id = record(fields);
  const result = await deliver(id, { address, text, fields, session, mark, force, run });

  if (result.held) {
    ensureDrainer();

    return (
      `held: ${address} has a dialog open (${result.why}); nothing was typed. Logged as ${id}: ` +
      'herd types it once the dialog closes, and herd sends --unconfirmed shows its verdict. ' +
      'Do not resend.'
    );
  }

  return result.message;
}

// Types a recorded send and logs the verdict. `held` comes back instead when hc refused because
// the target shows a dialog: `send` keeps it for the drainer, and the drainer leaves it held.
// `extra` rides on every state row, so a released held send carries its fresh bookmark.
export async function deliver(
  id,
  { address, text, fields, session, mark, force, run, extra = {} }
) {
  const since = Date.now();
  let raw;
  let problem;

  try {
    // Core can hold a send for a person's unfinished draft for 60 seconds by default.
    const args = ['send', '--json', ...(force ? ['--force'] : []), '--', address, text];

    raw = run('hc', args, 90000);
  } catch (e) {
    problem = transportError(e);
  }

  const dialog = problem ? dialogOf(problem) : null;

  if (dialog) {
    if (!holdUnlessCancelled(id, `hc refused, ${dialog}; nothing was typed`)) {
      return { cancelled: true, message: `${address}: cancelled; nothing was typed [${id}]` };
    }

    return { held: true, why: dialog };
  }

  // hc refused before typing (no such terminal) or never ran: tell the sender now, instead of
  // leaving a send that turns `lost` ten minutes later and gets resent.
  const untyped = problem ? untypedBy(problem) : null;

  if (untyped) {
    markSend(id, 'failed', untyped, { ...extra, refused: true });
    process.exitCode = 1;

    return { message: `refused: ${address}: ${untyped} [${id}]` };
  }

  let observed = '';
  let seen = null;

  try {
    seen = await sawReceipt(mark, session?.program, text, since);

    if (seen?.kind === 'accepted' && localSession(address, hcGet(address))?.id === session.id) {
      markSend(id, 'accepted', 'matching new user turn', { ...extra, receipt: seen.key });

      const note = problem ? ` (${problem})` : '';

      return { message: `accepted by ${address}: matching new user turn${note} [${id}]` };
    }

    if (session?.program === 'claude' && showsInput(address, text, run)) {
      observed = 'matching text visible in the input area (draft or suggestion)';
    }
  } catch {
    // A disappearing transcript or screen leaves the handoff unconfirmed.
  }

  let started = false;

  try {
    started = JSON.parse(raw).started === true;
  } catch {
    // Older hc output has no structured start signal.
  }

  if (started) {
    observed = [observed, 'hc observed working'].filter(Boolean).join(', ');
  }

  const queuedBy =
    (seen?.kind === 'queued' && 'enqueued in its transcript') ||
    (queuedOnScreen(address, run, fields.program) && 'agy shows it in its queued messages') ||
    (fields.busy && 'target was mid-turn');

  if (queuedBy) {
    const on = seen?.kind === 'queued' ? { queuedOn: seen.key } : {};

    markSend(id, 'queued', queuedBy, { ...extra, ...on });
    observed = [observed, `queued (${queuedBy})`].filter(Boolean).join(', ');
  } else if (problem || extra.deliveredAt) {
    markSend(id, 'sent', problem ?? 'typed after its dialog closed', extra);
  }

  if (problem) {
    process.exitCode = 1;
  }

  const evidence = [problem ?? 'hc send returned successfully', observed]
    .filter(Boolean)
    .join(', ');

  return {
    message:
      `${address}: ${evidence}; acceptance unconfirmed. Logged as ${id}: herd sends ` +
      '--unconfirmed shows its verdict. Check before retrying.',
  };
}

// hc's refusal for a target showing a dialog ('blocked (question)'), or null for any other
// problem. Typing would answer the dialog, so the send waits for it instead.
export function dialogOf(problem) {
  const last = String(problem ?? '')
    .trim()
    .split('\n')
    .at(-1)
    .trim();

  try {
    const error = JSON.parse(last)?.error;

    return error?.kind === 'blocked' ? `blocked: ${error.message ?? 'a dialog is open'}` : null;
  } catch {
    return null;
  }
}

// A send with another session condition may be refused later, so it is no twin.
function heldTwin(fields) {
  const sha = hashOf(fields.text);

  return sends().find(
    (s) =>
      (s.state === 'held' || isDelivering(s)) &&
      s.target === fields.target &&
      s.sha === sha &&
      s.expected === fields.expected
  );
}
