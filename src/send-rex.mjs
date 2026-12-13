// herd send on Rex: the same rules and evidence as send.mjs on Herdr, through Rex. The text goes
// in as one paste event (block.event paste), re-read in Claude's composer before pressing Enter;
// the receipt is a matching new user turn in the session's transcript, read from its end as it
// was before the send. A timeout or a missing receipt leaves the send unconfirmed and logged;
// nothing resends it.
import { setTimeout as delay } from 'node:timers/promises';
import { programOf } from './transcripts/transcript.mjs';
import * as rexMod from './backends/rex.mjs';
import { liveClaudeSessions } from './liveness.mjs';
import { parseSendArgs, SEND_USAGE } from './send-args.mjs';
import { promptArgs } from './new.mjs';
import { mark as markSend, record, sends } from './outbox.mjs';
import { relaunchEnv, relaunchFlags, resumeArgvOf } from './snapshot.mjs';
import {
  agentViewRefusal,
  bookmark,
  composerAgentOf,
  composerBox,
  cursorInList,
  cursorOnMain,
  holdsPaste,
  inputShows,
  localSession,
  receiptWaitMs,
  resumeOnScreen,
  sawReceipt,
  vtScreen,
} from './send.mjs';

// A resumed agent loads its history before it reads the first prompt.
const RESUME_RECEIPT_MS = 20000;

// Bounded paste -> re-read confirmation window before pressing Enter on Claude.
const PASTE_CONFIRM_MS = 1500;
const PASTE_STEP_MS = 100;

// One send at a time per session (or target when sessionless): a second while unconfirmed could
// interleave.
const IN_FLIGHT_MS = 60 * 1000;

const PROGRAMS = { claude: 'claude', codex: 'codex', agy: 'antigravity' };
const APP_PROGRAMS = { 'claude-code': 'claude', codex: 'codex', antigravity: 'antigravity' };
const KNOWN_STATES = new Set(['idle', 'working', 'done', 'blocked', 'error']);
const SHELL_META = /[;|&><\n()$`]/;

const formatBlockAddress = (id, siblings = null) =>
  siblings ? rexMod.disambiguateBlockAddress(id, siblings) : rexMod.blockAddress(id);

function processInfoNow(io, found) {
  try {
    return io.process(found.session, found.block) ?? null;
  } catch {
    return null;
  }
}

const processNow = (io, found) => processInfoNow(io, found)?.foreground ?? null;

/**
 * The text in Claude's input box (between the last two rules, after ❯), or null when the screen
 * shows no such box.
 */
export function composerOf(lines) {
  const box = composerBox(lines);

  return box.found ? box.rawText : null;
}

// Prefers VT capture (preserves SGR dim for placeholders/suggestions vs typed drafts) when the
// Rex backend exposes `captureVt`; falls back to plain `capture`.
function readScreen(io, found) {
  if (typeof io.captureVt === 'function') {
    const raw = vtScreen(io.captureVt(found.session, found.block));

    return { raw, ansi: true, lines: raw.split(/\r?\n/) };
  }

  const raw = String(io.capture(found.session, found.block) ?? '');

  return { raw, ansi: false, lines: raw.split(/\r?\n/) };
}

function capturePlainLines(io, found) {
  if (typeof io.capture === 'function') {
    return String(io.capture(found.session, found.block) ?? '').split(/\r?\n/);
  }

  return composerBox(readScreen(io, found).raw).plain;
}

/**
 * DEC private mode 2004 (`bracketed_paste`) from `block.method modes`:
 * `true` when set, `false` when explicitly off, `null` when absent/unreadable.
 */
export function bracketedPasteState(modes) {
  const list = modes?.modes;

  if (!Array.isArray(list)) {
    return null;
  }

  const entry = list.find((m) => m?.name === 'bracketed_paste' || (m?.number === 2004 && !m?.ansi));

  return entry ? Boolean(entry.set) : null;
}

function statusOfBlock(found, io, usedFindBlock) {
  const t = found.terminal;

  if (t.status !== null && t.status !== undefined && KNOWN_STATES.has(t.status)) {
    return {
      status: t.status,
      statusUnknown: false,
      kind: t.statusKind ?? t.statusDetail?.kind ?? t.kind ?? null,
      msg: t.statusMsg ?? t.statusDetail?.msg ?? t.msg ?? null,
    };
  }

  // `rexFindBlock` already queried `program_status` for the matched block; avoid a duplicate call.
  if (usedFindBlock || typeof io.programStatus !== 'function') {
    return { status: null, statusUnknown: true, kind: null, msg: null };
  }

  try {
    return rexMod.rexStatus(io.programStatus(found.session, found.block), t.process?.pid ?? null);
  } catch {
    return { status: null, statusUnknown: true, kind: null, msg: null };
  }
}

function refuse(base, reason, extra = {}) {
  const id = record({ ...base, ...extra, refused: true });

  markSend(id, 'failed', reason);
  process.exitCode = 1;

  return `${reason} [${id}]`;
}

const clippedDraft = (text) => (text.length > 60 ? `${text.slice(0, 59)}…` : text);

// The agent list under Claude's composer, as on Herdr: ↓ focuses it, ↑ moves, Enter views the
// row, Esc returns to the composer. Physical key names, so no layout or binding can remap them.
async function viewMain(io, found) {
  const pause = Math.min(400, receiptWaitMs(400));

  const press = async (key) => {
    io.key(found.session, found.block, key);

    if (pause > 0) {
      await delay(pause);
    }

    return readScreen(io, found).lines;
  };

  let lines = readScreen(io, found).lines;

  for (let i = 0; i < 3 && !cursorInList(lines); i++) {
    lines = await press('[ArrowDown]');
  }

  for (let i = 0; i < 40 && cursorInList(lines) && !cursorOnMain(lines); i++) {
    lines = await press('[ArrowUp]');
  }

  if (!cursorOnMain(lines)) {
    // Only press Esc when focus actually entered the agent list; a blind Esc would interrupt an
    // active Claude turn.
    if (cursorInList(lines)) {
      await press('esc');
    }

    return false;
  }

  await press('enter');
  await press('esc');

  const after = readScreen(io, found);

  return composerAgentOf(after.raw, { ansi: after.ansi }) === null;
}

/**
 * Splits a printed shell resume line into static argv tokens (single quotes, double quotes with
 * `\"`/`\\`, unquoted backslash escapes). Rejects dynamic shell syntax (`$`, `` ` ``, `;`, `|`,
 * `&`, redirects, subshells, unclosed quotes) by returning `null`.
 */
export function splitShellWords(line) {
  const s = String(line ?? '').trim();

  if (!s) {
    return null;
  }

  const words = [];
  let word = null;
  let i = 0;

  while (i < s.length) {
    const ch = s[i];

    if (ch === ' ' || ch === '\t') {
      if (word !== null) {
        words.push(word);
        word = null;
      }

      i++;
      continue;
    }

    if (ch === "'") {
      const end = s.indexOf("'", i + 1);

      if (end < 0) {
        return null;
      }

      word = (word ?? '') + s.slice(i + 1, end);
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      let part = '';

      i++;

      while (i < s.length && s[i] !== '"') {
        if (s[i] === '$' || s[i] === '`') {
          return null;
        }

        if (s[i] === '\\') {
          if (i + 1 >= s.length) {
            return null;
          }

          const next = s[i + 1];

          part += next === '"' || next === '\\' ? next : `\\${next}`;
          i += 2;
          continue;
        }

        part += s[i++];
      }

      if (i >= s.length) {
        return null;
      }

      word = (word ?? '') + part;
      i++;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= s.length) {
        return null;
      }

      word = (word ?? '') + s[i + 1];
      i += 2;
      continue;
    }

    if (SHELL_META.test(ch)) {
      return null;
    }

    word = (word ?? '') + ch;
    i++;
  }

  if (word !== null) {
    words.push(word);
  }

  return words.length ? words : null;
}

/**
 * The argv that resumes an agent from the line it printed as it exited, preserving allowlisted
 * flags and account env vars (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` from the line or `transcript`).
 */
export function resumeArgvFromLine(resume, transcript = null) {
  const tokens = splitShellWords(resume.line);

  if (!tokens) {
    return null;
  }

  const program = PROGRAMS[resume.program] ?? resume.program;
  const flags = relaunchFlags(tokens, program);
  const env = relaunchEnv(tokens, program, transcript);

  return resumeArgvOf(program, resume.id, flags, env);
}

// A send to this session (or target when sessionless) still waiting for its verdict.
function inFlight(session, target, now = Date.now()) {
  return sends().find((s) => {
    if (s.state !== 'sent' || s.refused || now - Date.parse(s.at) >= IN_FLIGHT_MS) {
      return false;
    }

    return session
      ? s.session === session
      : !s.session && s.backend === 'rex' && s.target === target;
  });
}

function refusedShellText(address, what, resume) {
  const tail = resume
    ? `Its agent left: ${resume.line}. Run herd --backend rex send --resume ${address} <text> to ` +
      'relaunch it (a new window) with this message as its first prompt.'
    : 'No resume command is on its screen; start the work in a new window instead.';

  return `refused: ${address} has no agent running (${what} in front); nothing was typed. ${tail}`;
}

async function resumeIn(found, base, io, liveElsewhere) {
  const lines = capturePlainLines(io, found);
  const resume = resumeOnScreen(lines);

  if (!resume) {
    return refuse(
      base,
      `refused: ${base.target} has no agent running and no resume line on its screen; nothing was typed`
    );
  }

  // Only Claude records which process runs a session, so only its resume can be checked.
  if (resume.program !== 'claude') {
    return refuse(
      base,
      `refused: herd can't tell whether ${resume.program} session ${resume.id} runs elsewhere, ` +
        'so it does not resume it on rex; run its resume line yourself'
    );
  }

  if (!found.terminal.process?.cwd) {
    return refuse(
      base,
      `refused: ${base.target}'s working directory can't be read; nothing opened`
    );
  }

  const pid = liveElsewhere([resume.id]).get(resume.id);

  if (pid) {
    return refuse(
      base,
      `refused: session ${resume.id} is already live in process ${pid}; a second copy would be ` +
        'two writers on one session. Send to that one instead'
    );
  }

  const program = PROGRAMS[resume.program] ?? resume.program;
  const folder = found.terminal.process?.cwd ?? '';
  let mark = null;

  try {
    mark = bookmark({ id: resume.id, cwd: folder, program });
  } catch {
    // No transcript found: the verifier searches every transcript later.
  }

  const argv = resumeArgvFromLine(resume, mark?.path ?? null);

  if (!argv) {
    return refuse(
      base,
      `refused: ${base.target}'s resume line has shell syntax herd won't split (${resume.line}); ` +
        'run it yourself'
    );
  }

  const full = [...argv, ...promptArgs(argv, base.text)];
  const id = record({
    ...base,
    via: 'resume',
    replaces: base.target,
    program,
    session: resume.id,
    argv: full,
    transcript: mark?.path ?? null,
    offset: mark?.offset ?? 0,
    ino: mark?.file?.ino ?? null,
  });
  const since = Date.now();
  let opened;

  try {
    opened = io.cli(
      rexMod.windowNewArgs(found.session, { folder, argv: full, name: found.tab.name || undefined })
    );
  } catch (e) {
    markSend(id, 'failed', `rex window new failed: ${e.stderr?.toString().trim() || e.message}`);
    process.exitCode = 1;

    return `${base.target}: could not open a window to resume ${resume.id} [${id}]`;
  }

  const block = opened.block_ids?.[0];
  const where = formatBlockAddress(block, found.allBlockIds ?? null) ?? 'a new window';

  markSend(id, 'sent', `resumed as ${where}`, { target: where });

  const seen = await sawReceipt(mark, program, base.text, since, receiptWaitMs(RESUME_RECEIPT_MS));

  if (seen?.kind === 'accepted') {
    markSend(id, 'accepted', 'first user turn of the resumed session', { receipt: seen.key });

    return `accepted: resumed ${resume.program} ${resume.id} in ${where} with the message as its first prompt [${id}]`;
  }

  return (
    `${base.target}: resumed ${resume.program} ${resume.id} in ${where}; the message is its first ` +
    `prompt, acceptance unconfirmed so far. herd sends --unconfirmed follows it [${id}]`
  );
}

// Re-reads Claude's composer after a paste before pressing Enter, so a concurrent draft or
// popped-up dialog is never submitted. On VT screens (`ansi: true`), requires positive confirmation
// of the non-dim pasted text; on plain capture without VT, allows an empty composer (static stub
// compatibility) while still refusing any non-matching text or missing input box.
async function confirmPaste(
  io,
  found,
  text,
  expectedPid,
  { timeoutMs = receiptWaitMs(PASTE_CONFIRM_MS), stepMs = PASTE_STEP_MS } = {}
) {
  const until = performance.now() + timeoutMs;
  let lastScreen = null;
  let lastBox = null;

  while (true) {
    const remaining = until - performance.now();

    if (remaining > 0) {
      await delay(Math.min(stepMs, remaining));
    }

    let screen;

    try {
      screen = readScreen(io, found);
    } catch {
      return { ok: false, reason: "screen couldn't be re-read after paste; Enter was not pressed" };
    }

    const box = composerBox(screen.raw);

    lastScreen = screen;
    lastBox = box;

    const shown = screen.ansi ? box.text : box.rawText;

    if (box.found && (!screen.ansi || !box.hint) && holdsPaste(shown, text)) {
      const info = processInfoNow(io, found);

      if (info?.last_exit || info?.foreground?.pid !== expectedPid) {
        return {
          ok: false,
          reason: 'foreground process changed after paste; Enter was not pressed',
        };
      }

      return { ok: true, matched: true };
    }

    if (performance.now() >= until) {
      break;
    }
  }

  if (lastBox && !lastBox.found) {
    return { ok: false, reason: 'Claude input box disappeared after paste; Enter was not pressed' };
  }

  if (lastBox?.found && !lastBox.empty && (!lastScreen?.ansi || !lastBox.hint)) {
    return {
      ok: false,
      reason:
        'composer text did not match paste after write (possible concurrent draft); ' +
        'Enter was not pressed',
    };
  }

  if (lastScreen?.ansi) {
    return { ok: false, reason: 'paste did not appear in Claude input box; Enter was not pressed' };
  }

  const info = processInfoNow(io, found);

  if (info?.last_exit || info?.foreground?.pid !== expectedPid) {
    return { ok: false, reason: 'foreground process changed after paste; Enter was not pressed' };
  }

  return { ok: true, matched: false };
}

function queuedOnScreenRex(io, found, program) {
  if (program !== 'antigravity') {
    return false;
  }

  try {
    return capturePlainLines(io, found).some((line) => /queued message/i.test(line));
  } catch {
    return false;
  }
}

async function findTarget(address, io) {
  return { found: await rexMod.rexFindBlock(io, address), usedFindBlock: true };
}

/** `herd --backend rex send [--lead] [--resume] <rex:block> <text…>`. */
export async function rexSend(
  argv,
  { io = rexMod.REX_IO, liveElsewhere = liveClaudeSessions } = {}
) {
  const {
    lead,
    resume: resumeAsked,
    force,
    expectSession,
    address,
    text,
    error,
  } = parseSendArgs(argv);

  if (error || force) {
    process.exitCode = 1;

    return (
      error ?? 'herd --backend rex send has no --force: read the block first; nothing was sent'
    );
  }

  if (!address || !text) {
    return SEND_USAGE;
  }

  const { found, usedFindBlock } = await findTarget(address, io);
  const selfBlock = io.self?.() ?? null;
  const base = {
    backend: 'rex',
    from: {
      terminal: formatBlockAddress(selfBlock),
      session: process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CODEX_THREAD_ID ?? null,
    },
    target: address,
    text,
  };

  if (process.env.HERD_RESEND_OF) {
    base.resendOf = process.env.HERD_RESEND_OF;
  }

  if (rexMod.isSelf(found.block, selfBlock)) {
    return refuse(base, "refused: that's this session");
  }

  if (!found.terminal.app || found.terminal.exited) {
    if (expectSession) {
      return refuse(base, 'refused: no agent to verify the expected session. Nothing was typed.');
    }

    const shellOrExited = rexMod.isShell(found.terminal) || Boolean(found.terminal.exited);

    if (resumeAsked && shellOrExited) {
      return resumeIn(found, base, io, liveElsewhere);
    }

    const what = found.terminal.exited
      ? 'finished terminal'
      : (found.terminal.foreground ?? 'nothing readable');

    if (shellOrExited) {
      let resume = null;

      try {
        resume = resumeOnScreen(capturePlainLines(io, found));
      } catch {
        // An unreadable screen still refuses the bare shell.
      }

      return refuse(base, refusedShellText(address, what, resume), {
        program: null,
        resumable: resume?.line ?? null,
      });
    }

    return refuse(
      base,
      `refused: ${address} has no agent running (${what} in front); nothing was typed`
    );
  }

  if (resumeAsked) {
    process.stdout.write(`note: ${address} has an agent running; --resume ignored.\n`);
  }

  const detail = rexMod.detailOf(found, io);
  let session = null;
  let mark = null;

  try {
    session = localSession(address, detail);
    mark = bookmark(session);
  } catch {
    // Missing history still permits a send with no receipt.
  }

  if (expectSession && session?.id !== expectSession) {
    return refuse(base, 'refused: could not verify the expected session. Nothing was typed.', {
      expected: expectSession,
      session: session?.id ?? null,
    });
  }

  const program =
    session?.program ??
    programOf(detail?.foreground, detail) ??
    APP_PROGRAMS[found.terminal.app] ??
    null;
  const statusInfo = statusOfBlock(found, io, usedFindBlock);
  const busy =
    statusInfo.status === 'working'
      ? true
      : statusInfo.status === 'idle' || statusInfo.status === 'done'
        ? false
        : null;

  const busySend = inFlight(session?.id ?? null, address);

  if (busySend) {
    return refuse(
      { ...base, program, session: session?.id ?? null },
      `refused: a send to ${address} a moment ago (${busySend.id}) is still unconfirmed; ` +
        'herd sends --unconfirmed shows it. Check before sending again'
    );
  }

  const fields = {
    ...base,
    program,
    session: session?.id ?? null,
    transcript: mark?.path ?? null,
    offset: mark?.offset ?? 0,
    ino: mark?.file?.ino ?? null,
    busy,
  };

  if (statusInfo.status === 'blocked') {
    const kind = statusInfo.kind ? ` (${statusInfo.kind})` : '';

    return refuse(
      fields,
      `refused: ${address} is blocked${kind} waiting at a prompt or dialog; nothing was typed. ` +
        `Run herd --backend rex read ${address} first`
    );
  }

  if (statusInfo.status === 'error') {
    const msg = statusInfo.msg ? ` (${statusInfo.msg})` : '';

    return refuse(
      fields,
      `refused: ${address} reports an error state${msg}; nothing was typed. ` +
        `Run herd --backend rex read ${address} first`
    );
  }

  const isClaude = found.terminal.app === 'claude-code' || session?.program === 'claude';

  if (isClaude) {
    let screen;

    try {
      screen = readScreen(io, found);
    } catch (e) {
      return refuse(
        fields,
        `refused: ${address}'s screen can't be read (${e.message}); nothing was typed`
      );
    }

    let box = composerBox(screen.raw);

    if (!box.found) {
      return refuse(
        fields,
        `refused: ${address} shows no Claude input box (a prompt or dialog may be open); ` +
          `nothing was typed. Run herd --backend rex read ${address} first`
      );
    }

    let agent = composerAgentOf(screen.raw, { ansi: screen.ansi });

    if (agent && lead) {
      if (screen.ansi && !box.empty) {
        return refuse(
          fields,
          `refused: ${address} holds an unsent draft ("${clippedDraft(box.text)}") while aimed ` +
            `at @${agent.name}; cannot switch to main safely. Clear or send it first`
        );
      }

      try {
        if (await viewMain(io, found)) {
          screen = readScreen(io, found);
          box = composerBox(screen.raw);
          agent = composerAgentOf(screen.raw, { ansi: screen.ansi });
        }
      } catch {
        // Still addressed to the agent: refused below.
      }
    }

    if (agent) {
      return refuse(fields, agentViewRefusal(address, agent, 'rex'));
    }

    // Only VT captures preserve SGR dim; plain text cannot tell a dim prompt suggestion apart
    // from a user's typed draft.
    if (screen.ansi && !box.empty) {
      return refuse(
        fields,
        `refused: ${address} holds an unsent draft in Claude's input box ` +
          `("${clippedDraft(box.text)}"); nothing was typed. Send or clear it first`
      );
    }
  }

  // Rex turns '\n' into '\r' inside `block.event paste` when DEC mode 2004 is off, which would
  // submit each line separately.
  if (/[\r\n]/.test(text) && typeof io.modes === 'function') {
    let pasteMode = null;

    try {
      pasteMode = bracketedPasteState(io.modes(found.session, found.block));
    } catch {
      // Unreadable modes: fall through (only explicit `false` blocks the paste).
    }

    if (pasteMode === false) {
      return refuse(
        fields,
        `refused: ${address} has bracketed paste (DEC mode 2004) off; multi-line paste would ` +
          'turn newlines into Enter and submit early. Nothing was typed'
      );
    }
  }

  // The agent may have quit since the block was read: the process in front must be the same.
  const preProc = processInfoNow(io, found);

  if (preProc?.last_exit || preProc?.foreground?.pid !== detail.foreground?.pid) {
    return refuse(
      fields,
      `refused: ${address}'s foreground process changed since it was read; nothing was typed`
    );
  }

  // Written before anything is typed: a crash from here on still leaves a send to verify.
  const id = record(fields);
  const since = Date.now();
  let problem = null;

  try {
    io.paste(found.session, found.block, text);

    if (isClaude) {
      const check = await confirmPaste(io, found, text, detail.foreground?.pid);

      if (!check.ok) {
        problem = check.reason;
      } else {
        io.key(found.session, found.block, 'enter');
      }
    } else {
      const pause = Math.min(150, receiptWaitMs(150));

      if (pause > 0) {
        await delay(pause);
      }

      io.key(found.session, found.block, 'enter');
    }
  } catch (e) {
    problem = `rex failed: ${e.stderr?.toString().trim() || e.message}`;
  }

  let observed = '';
  let seen = null;

  try {
    seen = await sawReceipt(mark, program, text, since);

    if (seen?.kind === 'accepted') {
      const fresh = { ...found, terminal: { ...found.terminal, process: processNow(io, found) } };
      const after = localSession(address, rexMod.detailOf(fresh, io));

      if (after?.id && after.id === session?.id) {
        markSend(id, 'accepted', 'matching new user turn', { receipt: seen.key });

        return `accepted by ${address}: matching new user turn${problem ? ` (${problem})` : ''} [${id}]`;
      }
    }

    if (isClaude && inputShows(readScreen(io, found).raw, text)) {
      observed = 'matching text visible in the input area (draft or suggestion)';
    }
  } catch {
    // A disappearing transcript or screen leaves the handoff unconfirmed.
  }

  const queuedBy =
    (seen?.kind === 'queued' && 'enqueued in its transcript') ||
    (queuedOnScreenRex(io, found, program) && 'agy shows it in its queued messages') ||
    (fields.busy && !problem && 'target was mid-turn');

  if (queuedBy) {
    markSend(id, 'queued', queuedBy);
    observed = [observed, `queued (${queuedBy})`].filter(Boolean).join(', ');
  } else if (problem) {
    markSend(id, 'sent', problem);
  }

  if (problem) {
    process.exitCode = 1;
  }

  const evidence = [problem ?? 'rex took the paste and Enter', observed].filter(Boolean).join(', ');

  return (
    `${address}: ${evidence}; acceptance unconfirmed. Logged as ${id}: herd sends --unconfirmed ` +
    'shows its verdict. Check before retrying.'
  );
}
