import { parseSendArgs } from '../src/send-args.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const herd = fileURLToPath(new URL('../src/herd.mjs', import.meta.url));
const id = '00000000-0000-4000-8000-000000000001';
const text = '--check this handoff';

// Every subprocess uses a scratch home. The shim records every mutation, including extra Enter.
function fixture(t, mode, program = 'claude', flags = []) {
  const dir = mkdtempSync(join(tmpdir(), 'herd-send-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const session = join(dir, '.claude/sessions');
  const project = join(dir, '.claude/projects/-fixture');

  mkdirSync(session, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(session, '31.json'), JSON.stringify({ sessionId: id, cwd: '/fixture' }));

  let path = join(project, id + '.jsonl');

  if (program === 'codex') {
    const day = join(dir, '.codex/sessions/2026/11/22');

    mkdirSync(day, { recursive: true });
    path = join(day, 'rollout-fixture-' + id + '.jsonl');
  }

  if (program === 'agy') {
    const logs = join(dir, '.gemini/antigravity-cli/brain', id, '.system_generated/logs');

    mkdirSync(logs, { recursive: true });
    path = join(logs, 'transcript.jsonl');
  }

  const prompt = (value) => {
    if (program === 'codex') {
      const content = [{ type: 'input_text', text: value }];

      return { type: 'response_item', payload: { type: 'message', role: 'user', content } };
    }

    if (program === 'agy') {
      return {
        step_index: 1,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>' + value + '</USER_REQUEST>',
      };
    }

    return { type: 'user', message: { role: 'user', content: value } };
  };

  const record = prompt(mode === 'wrapped' ? '<hc from="t99 brain">' + text + '</hc>' : text);

  if (mode === 'stale') {
    record.timestamp = '2025-01-01T00:00:00.000Z';
  }

  const row = JSON.stringify(record) + '\n';

  writeFileSync(path, row);
  const shim = readFileSync(new URL('./fixtures/send-hc.cjs', import.meta.url));

  writeFileSync(join(dir, 'hc'), shim, { mode: 0o755 });

  for (const cmd of ['sqlite3', 'lsof']) {
    writeFileSync(join(dir, cmd), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }

  const log = join(dir, 'calls');
  const env = {
    PATH: dir + ':' + process.env.PATH,
    HOME: dir,
    HC_TERMINAL_ID: 't99',
    MODE: mode,
    LOG: log,
    ROW: row,
    TRANSCRIPT: path,
    PROGRAM: program,
    SESSION: id,
    FREE: join(dir, 'free'),
    FROM_LOG: join(dir, 'from'),
    HERD_HELD_SPAWN: '0',
  };
  const result = spawnSync(herd, ['send', ...flags, 't7', text], { env, encoding: 'utf8' });

  assert.ifError(result.error);
  result.home = dir;
  result.env = env;
  result.log = log;

  if (mode === 'teammate-lead') {
    return { ...result, calls: readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) };
  }

  if (mode === 'teammate' || mode === 'shell' || flags.includes('--expect-session')) {
    return { ...result, sent: readFileSync(log, { flag: 'a+', encoding: 'utf8' }).trim() };
  }

  const calls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'send');
  assert.deepEqual(calls[0].slice(-2), ['t7', text]);

  return result;
}

test('an old identical turn and text visible in the composer do not confirm submission', (t) => {
  const result = fixture(t, 'draft');

  assert.match(result.stdout, /input area.*unconfirmed/i);
  assert.equal(result.status, 0);
});

for (const agent of ['claude', 'codex', 'agy']) {
  test(agent + ' accepts the exact prompt after hc returns', (t) => {
    const result = fixture(t, 'delayed', agent);

    assert.match(result.stdout, /accepted by t7/i);
    assert.equal(result.status, 0);
  });
}

test('a busy signal by itself cannot verify the text', (t) => {
  assert.match(fixture(t, 'busy', 'codex').stdout, /working.*unconfirmed/i);
});

test('a timeout without a receipt stays uncertain and preserves failure', (t) => {
  const result = fixture(t, 'timeout', 'codex');

  assert.match(result.stdout, /timed out.*unconfirmed/i);
  assert.notEqual(result.status, 0);
});

test('a receipt survives a transport timeout without a second send', (t) => {
  const result = fixture(t, 'timeout-received');

  assert.match(result.stdout, /accepted by t7.*timed out/i);
  assert.equal(result.status, 0);
});

test('receipt belongs to the same session after the send', (t) => {
  assert.match(fixture(t, 'changed').stdout, /acceptance unconfirmed/i);
});

test('replayed rows with an older timestamp cannot confirm the send', (t) => {
  assert.match(fixture(t, 'stale').stdout, /acceptance unconfirmed/i);
});

test('a matching hc envelope from the caller counts as its prompt', (t) => {
  assert.match(fixture(t, 'wrapped').stdout, /accepted by t7/i);
});

test('an input addressed to a teammate is refused before anything is typed', (t) => {
  const result = fixture(t, 'teammate');

  assert.match(result.stdout, /refused: t7's input is addressed to teammate @w21-seg-6/);
  assert.equal(result.sent, '');
  assert.equal(result.status, 1);
});

test('--lead moves a teammate-addressed input back to main, then sends', (t) => {
  const result = fixture(t, 'teammate-lead', 'claude', ['--lead']);
  const keys = result.calls.filter((c) => c[0] === 'keys').map((c) => c.at(-1));

  assert.deepEqual(keys, ['down', 'down', 'enter', 'esc']);
  assert.deepEqual(result.calls.at(-1).slice(-2), ['t7', text]);
  assert.doesNotMatch(result.stdout, /refused/);
});

const outbox = (result) =>
  readFileSync(join(result.home, '.local/state/herd/sends.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);

test('a pane whose agent exited to a shell is refused, logged, and nothing is typed', (t) => {
  const result = fixture(t, 'shell');

  assert.match(result.stdout, /refused: t7 has no agent running \(bare zsh\); nothing was typed/);
  assert.match(result.stdout, /claude --model m --resume 0{8}-/);
  assert.equal(result.sent, '');
  assert.equal(result.status, 1);

  const rows = outbox(result);

  assert.equal(rows[0].event, 'send');
  assert.equal(rows[0].refused, true);
  assert.equal(rows.at(-1).state, 'failed');
});

test('--resume relaunches the exited agent with its launch flags and the text as its prompt', (t) => {
  const result = fixture(t, 'shell', 'claude', ['--resume']);
  const calls = result.sent.split('\n').map(JSON.parse);
  const run = calls.find((c) => c[0] === 'run');

  assert.deepEqual(run.slice(run.indexOf('--') + 1), [
    'claude',
    '--model',
    'm',
    '--resume',
    id,
    text,
  ]);
  assert.ok(!calls.some((c) => c[0] === 'send'));
  assert.match(result.stdout, /accepted: resumed claude .* in t8/);
  assert.equal(outbox(result).at(-1).state, 'accepted');
});

test('every send is logged with its text before hc types it, then its verdict', (t) => {
  const result = fixture(t, 'delayed');
  const rows = outbox(result);

  assert.equal(rows[0].event, 'send');
  assert.equal(rows[0].target, 't7');
  assert.equal(rows[0].from.terminal, 't99');
  assert.equal(rows.at(-1).state, 'accepted');

  const body = readFileSync(
    join(result.home, '.local/state/herd/texts', rows[0].id + '.txt'),
    'utf8'
  );

  assert.equal(body, text);
});

// Replays s261127T221014-9004 and s261201T212509-9aa8 (logged `sent`, called lost ten minutes
// later) and s261213T145455-73f5 (logged failed; the sender never retried): a dialog is open,
// so nothing is typed and the send is held for the drainer.
test('a send hc refuses as blocked is held, not failed, and tells the sender', (t) => {
  const result = fixture(t, 'blocked');
  const rows = outbox(result);

  assert.match(result.stdout, /held: t7 has a dialog open \(blocked: t7 is blocked \(question\)\)/);
  assert.match(result.stdout, /nothing was typed/);
  assert.match(result.stdout, /Do not resend/);
  assert.equal(result.status, 0);
  assert.equal(rows.at(-1).state, 'held');
  assert.equal(rows.at(-1).refused, undefined);
});

const herdIn = (result, argv, extra = {}) =>
  spawnSync(herd, argv, { env: { ...result.env, ...extra }, encoding: 'utf8' });

const callsOf = (result) => readFileSync(result.log, 'utf8').trim().split('\n').map(JSON.parse);

// Replays 2026-12-13: nine worker sends to the Bosun brain (t3ky) hit its open picker within
// minutes; one carried a question for Nathan and was lost. Held, then typed once it closed.
test('a held send is typed once the picker closes, as its sender, and judged as usual', (t) => {
  const result = fixture(t, 'picker');
  const held = outbox(result).at(-1);

  assert.equal(held.state, 'held');
  assert.match(result.stdout, /held: t7/);

  // Still open: the drainer looks, types nothing, and the send stays held.
  const waiting = herdIn(result, ['sends', '--deliver-held', '--once']);

  assert.match(waiting.stdout, new RegExp(`${held.id}  waiting  t7`));
  assert.equal(callsOf(result).filter((c) => c[0] === 'send').length, 1);
  assert.equal(outbox(result).at(-1).state, 'held');

  // The picker closes; the drainer runs from another pane (t50) but types as the sender (t99).
  writeFileSync(result.env.FREE, '');

  const freed = herdIn(result, ['sends', '--deliver-held', '--once'], { HC_TERMINAL_ID: 't50' });
  const rows = outbox(result);
  const sendCalls = callsOf(result).filter((c) => c[0] === 'send');

  assert.match(freed.stdout, new RegExp(`${held.id}  delivered  t7`));
  assert.equal(sendCalls.length, 2);
  assert.ok(sendCalls.every((c) => !c.includes('--force')));
  assert.deepEqual(sendCalls.at(-1).slice(-2), ['t7', text]);
  assert.equal(readFileSync(result.env.FROM_LOG, 'utf8').trim().split('\n').at(-1), 't99');
  assert.equal(rows.filter((r) => r.event === 'send').length, 1);
  assert.equal(rows.at(-1).id, held.id);
  assert.equal(rows.at(-1).state, 'accepted');
  assert.ok(rows.at(-1).deliveredAt);

  // Nothing is left held, and the verdict shows where senders look.
  assert.match(herdIn(result, ['sends', '--deliver-held', '--once']).stdout, /nothing held/);
  assert.match(herdIn(result, ['sends']).stdout, new RegExp(`${held.id}  accepted`));
});

test('the same words to the same held target are held once', (t) => {
  const result = fixture(t, 'picker');
  const again = herdIn(result, ['send', 't7', text]);
  const rows = outbox(result);

  assert.match(again.stdout, /already holds this message as s/);
  assert.equal(again.status, 0);
  assert.equal(rows.filter((r) => r.event === 'send').length, 1);
  assert.equal(callsOf(result).filter((c) => c[0] === 'send').length, 1);
});

// The picker reopens between the drainer's look and its send: hc refuses again, nothing is
// typed, and the send stays held for the next pass.
test('a picker that reopens before the send keeps it held', (t) => {
  const result = fixture(t, 'picker-race');
  const drained = herdIn(result, ['sends', '--deliver-held', '--once']);
  const rows = outbox(result);

  assert.match(drained.stdout, /waiting  t7/);
  assert.equal(callsOf(result).filter((c) => c[0] === 'send').length, 2);
  assert.equal(rows.at(-1).state, 'held');
  assert.deepEqual(
    rows.map((r) => r.state),
    ['sent', 'held', 'sent', 'held']
  );
});

test('a send held past its limit fails, still with nothing typed', (t) => {
  const result = fixture(t, 'picker');
  const drained = herdIn(result, ['sends', '--deliver-held', '--once'], { HERD_HELD_MAX_MS: '0' });
  const last = outbox(result).at(-1);

  assert.match(drained.stdout, /expired  t7/);
  assert.equal(last.state, 'failed');
  assert.equal(last.refused, true);
  assert.match(last.evidence, /never closed its dialog; nothing was typed/);
  assert.equal(callsOf(result).filter((c) => c[0] === 'send').length, 1);
});

test('a send that expires on an unreadable session says so, not that a dialog stayed open', (t) => {
  const result = fixture(t, 'picker', 'claude', ['--expect-session', id]);

  writeFileSync(result.env.FREE, '');
  writeFileSync(pidRecord(result), '{}');

  const args = ['sends', '--deliver-held', '--once'];
  const drained = herdIn(result, args, { HERD_HELD_MAX_MS: '0' });
  const last = outbox(result).at(-1);

  assert.match(drained.stdout, /expired  t7/);
  assert.match(last.evidence, /could not read which session t7 holds.*nothing was typed/);
  assert.doesNotMatch(last.evidence, /dialog/);
});

test('--force passes through to hc, which types into the dialog', (t) => {
  const result = fixture(t, 'blocked', 'claude', ['--force']);

  assert.match(result.stdout, /accepted by t7/);
  assert.equal(outbox(result).at(-1).state, 'accepted');
});

test('a send whose hc cannot start fails at once', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'herd-send-'));

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const nodeDir = dirname(process.execPath);
  const env = { HOME: home, PATH: `${nodeDir}:/usr/bin:/bin`, HC_TERMINAL_ID: '' };
  const result = spawnSync(herd, ['send', 't18', 'hello'], { env, encoding: 'utf8' });
  const rows = outbox({ home });

  assert.match(result.stdout, /cannot verify t18.*hc.*PATH.*nothing was typed/);
  assert.equal(result.status, 1);
  assert.equal(rows.at(-1).state, 'failed');
});

// A terminal address can change hands between inspection and delivery.
test('--expect-session types only into the session it names', (t) => {
  const other = '00000000-0000-4000-8000-000000000002';
  const wrong = fixture(t, 'delayed', 'claude', ['--expect-session', other]);

  assert.match(
    wrong.stdout,
    /refused: t7 holds session 00000000, not 00000000-0000-4000-8000-000000000002/
  );
  assert.match(wrong.stdout, /nothing was typed/);
  assert.ok(!wrong.sent.split('\n').some((line) => line.startsWith('["send"')), wrong.sent);
  assert.equal(wrong.status, 1);
  assert.equal(outbox(wrong).at(-1).state, 'failed');

  const right = fixture(t, 'delayed', 'claude', ['--expect-session', id]);

  assert.match(right.stdout, /accepted by t7/);
  assert.ok(
    right.sent.split('\n').some((line) => line.startsWith('["send"')),
    right.sent
  );
});

const other = '00000000-0000-4000-8000-000000000002';
const pidRecord = (result) => join(result.home, '.claude/sessions/31.json');
const drain = (result) => herdIn(result, ['sends', '--deliver-held', '--once']);

const typedCalls = (result) => callsOf(result).filter((c) => c[0] === 'send').length;

test('a held --expect-session message is never typed into another session', (t) => {
  const result = fixture(t, 'picker', 'claude', ['--expect-session', id]);

  assert.match(result.stdout, /held: t7/);
  writeFileSync(result.env.FREE, '');
  writeFileSync(pidRecord(result), '{}');
  assert.match(drain(result).stdout, /waiting  t7/);
  assert.equal(outbox(result).at(-1).state, 'held');

  writeFileSync(pidRecord(result), JSON.stringify({ sessionId: other, cwd: '/fixture' }));
  assert.match(drain(result).stdout, /changed  t7/);

  const last = outbox(result).at(-1);

  assert.equal(last.state, 'failed');
  assert.equal(last.refused, true);
  assert.match(last.evidence, /holds session .*0002, not .*0001; nothing was typed/);

  // Only the first try, which hc refused.
  assert.equal(typedCalls(result), 1);

  // A second try keeps the condition.
  assert.match(herdIn(result, ['resend', last.id]).stdout, /refused: t7 holds session/);
  assert.equal(typedCalls(result), 1);
});

test('a held --expect-session message is typed into the session it names', (t) => {
  const result = fixture(t, 'picker', 'claude', ['--expect-session', id]);

  writeFileSync(result.env.FREE, '');
  assert.match(drain(result).stdout, /delivered  t7/);
  assert.equal(typedCalls(result), 2);
});

test('a held message without --expect-session is for the tab, whatever session it holds', (t) => {
  const result = fixture(t, 'picker');

  writeFileSync(result.env.FREE, '');
  writeFileSync(pidRecord(result), JSON.stringify({ sessionId: other, cwd: '/fixture' }));
  assert.match(drain(result).stdout, /delivered  t7/);
});

test('the held-send drainer creates a state folder only its owner can read', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'herd-send-'));
  const state = join(home, 'state');

  t.after(() => rmSync(home, { recursive: true, force: true }));

  const env = { PATH: process.env.PATH, HOME: home, HERD_STATE_DIR: state, HERD_NO_VERIFY: '1' };
  const run = spawnSync(herd, ['sends', '--deliver-held', '--once'], { env, encoding: 'utf8' });

  assert.match(run.stdout, /nothing held/);
  assert.equal((statSync(state).mode & 0o777).toString(8), '700');
});

test('sends --ack cancels a held message', (t) => {
  const result = fixture(t, 'picker');
  const held = outbox(result).at(-1);

  assert.match(
    herdIn(result, ['sends', '--ack', held.id]).stdout,
    new RegExp(`acked 1; cancelled while held: ${held.id}`)
  );
  writeFileSync(result.env.FREE, '');
  assert.match(drain(result).stdout, /nothing held/);
  assert.equal(typedCalls(result), 1);

  // A drainer still running 0.1.2 ignores the ack row. It needs a final state row to stop.
  const rows = readFileSync(join(result.env.HOME, '.local/state/herd/sends.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.id === held.id);

  assert.equal(rows.at(-1).state, 'failed');
  assert.equal(rows.at(-1).refused, true);
});

test('ack during a blocked delivery stops the next drain from typing', (t) => {
  const result = fixture(t, 'picker-race');
  const { id } = outbox(result).at(-1);
  const first = herdIn(result, ['sends', '--deliver-held', '--once'], {
    TEST_HERD: herd,
    ACK_DURING_SEND: id,
  });

  writeFileSync(result.env.FREE, '');
  const next = herdIn(result, ['sends', '--deliver-held', '--once'], { MODE: 'picker' });

  assert.equal(typedCalls(result), 2, 'only the two blocked attempts may reach hc');
  assert.match(next.stdout, /nothing held/);
  assert.match(first.stdout, /cancelled  t7/);
  assert.match(readFileSync(result.log + '.ack', 'utf8'), /already being typed/);
  const last = outbox(result).at(-1);

  assert.equal(last.state, 'failed');
  assert.equal(last.refused, true);
  assert.match(last.evidence, /cancelled; nothing was typed/);
});

test('ack during successful delivery never promises cancellation', (t) => {
  const result = fixture(t, 'picker');
  const { id } = outbox(result).at(-1);

  writeFileSync(result.env.FREE, '');
  const first = herdIn(result, ['sends', '--deliver-held', '--once'], {
    TEST_HERD: herd,
    ACK_DURING_SEND: id,
  });
  const reply = readFileSync(result.log + '.ack', 'utf8');

  assert.match(reply, /already being typed/);
  assert.doesNotMatch(reply, /cancelled/);
  assert.match(first.stdout, /delivered  t7/);
  assert.equal(outbox(result).at(-1).state, 'accepted');
  assert.match(drain(result).stdout, /nothing held/);
  assert.equal(typedCalls(result), 2);
});

test('--expect-session needs a session id', () => {
  const bare = parseSendArgs(['--expect-session', 't7', 'hi']);

  assert.match(bare.error, /--expect-session takes a session id/);
});

// ---- Shared composer, paste placeholder, and send-rex safety tests ----

const sendMod = await import('../src/send.mjs');
const { bracketedPasteState, rexSend, resumeArgvFor } = await import('../src/send-rex.mjs');

test('parseSendArgs only consumes --lead, --resume and --force before <address>', () => {
  const none = { lead: false, resume: false, force: false, expectSession: null, error: null };

  assert.deepEqual(parseSendArgs(['--lead', 't7', 'run', 'herd', 'send', '--resume', 't8', 'hi']), {
    ...none,
    lead: true,
    address: 't7',
    text: 'run herd send --resume t8 hi',
  });
  assert.deepEqual(parseSendArgs(['t7', '--', '--lead', 'stay', '--resume']), {
    ...none,
    address: 't7',
    text: '--lead stay --resume',
  });
});

test('a flag in the wrong place is refused, never sent as an address or as text', () => {
  const before = parseSendArgs(['--force', 't14', '1']);

  assert.deepEqual(before, {
    lead: false,
    resume: false,
    force: true,
    expectSession: null,
    address: 't14',
    text: '1',
    error: null,
  });

  const after = parseSendArgs(['t14', '1', '--force']);

  assert.match(after.error, /--force after the text: put it before the address/);
  assert.match(after.error, /nothing was sent/);

  const first = parseSendArgs(['t386', '--force', 'msg']);

  assert.match(first.error, /--force after the text/);

  const unknown = parseSendArgs(['--now', 't14', '1']);

  assert.match(unknown.error, /herd send has no --now flag; nothing was sent/);
});

test('composerAgentOf catches @teammate, unnamed bg agent (with NBSP), and draft-hidden footer', () => {
  const teammate = '────────── @w21-seg-6 ─\n❯ Message @w21-seg-6…\n──────────\n  ◯ main';

  assert.deepEqual(sendMod.composerAgentOf(teammate), { name: 'w21-seg-6', kind: 'teammate' });
  assert.equal(sendMod.teammateOf(teammate.split('\n')), 'w21-seg-6');

  // Unnamed background agent with NBSP (\u00a0) after ❯ (plain text path, hc read).
  const unnamedPlain = [
    '────────── Bosun main-session targeting ─',
    '❯\u00a0Message @general-purpose…',
    '──────────',
  ];

  assert.deepEqual(sendMod.composerAgentOf(unnamedPlain), {
    name: 'general-purpose',
    kind: 'agent',
  });

  // On ANSI/VT, dim placeholder matches; non-dim typed text does not.
  const unnamedDim = [
    '────────── Bosun main-session targeting ─',
    '❯\u00a0\x1b[2mMessage @general-purpose…\x1b[22m',
    '──────────',
  ].join('\n');
  const typedNotDim = ['──────────', '❯\u00a0Message @general-purpose…', '──────────'].join('\n');

  assert.deepEqual(sendMod.composerAgentOf(unnamedDim, { ansi: true }), {
    name: 'general-purpose',
    kind: 'agent',
  });
  assert.equal(sendMod.composerAgentOf(typedNotDim, { ansi: true }), null);

  // Draft hides placeholder, but footer shows unselected main + selected background agent.
  const draftHidden = [
    '────────── Bosun main-session targeting ─',
    '❯ user draft hides placeholder',
    '──────────',
    '  -- INSERT -- ⏵⏵ bypass permissions on · 3 background tasks',
    '  ◯ main',
    '  ⏺ general-purpose  Working  31m 34s',
  ].join('\n');

  assert.deepEqual(sendMod.composerAgentOf(draftHidden, { ansi: true }), {
    name: 'general-purpose',
    kind: 'agent',
  });

  // Viewing main with background agents running must NOT refuse.
  const onMain = [
    '──────────',
    '❯ ',
    '──────────',
    '  ⏺ main',
    '  ◯ general-purpose  Working',
  ].join('\n');

  assert.equal(sendMod.composerAgentOf(onMain), null);
});

test('inputShows & vtScreen handle NBSP, labeled rules, cursor-forward gaps, and [Pasted text]', () => {
  assert.ok(sendMod.inputShows(['────── label ─', '❯\u00a0hello world', '──────'], 'hello world'));
  assert.ok(
    sendMod.inputShows(
      ['──────', '❯\u00a0[Pasted text #1 +3 lines]', '──────'],
      'line1\nline2\nline3\nline4'
    )
  );
  assert.ok(
    !sendMod.inputShows(
      ['──────', '❯\u00a0[Pasted text #1 +2 lines]', '──────'],
      'line1\nline2\nline3\nline4'
    )
  );
  assert.ok(sendMod.inputShows(['──────', '❯ [Pasted text #2 +1 line]', '──────'], 'a\nb'));
  assert.ok(sendMod.inputShows(['──────', '❯ [Pasted text #1]', '──────'], 'single long line'));
  assert.equal(sendMod.vtScreen('two\x1b[2Cwords'), 'two  words');
});

test('a Rex resume takes only the session id from the screen, flags from the newest snapshot', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herd-resume-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const transcript = `/Users/example/.claude-example/projects/-proj/${id}.jsonl`;
  const line = `claude --dangerously-skip-permissions --settings ./x.json --mcp-config ./m.json --resume ${id}`;
  const resume = sendMod.resumeOnScreen([line]);

  assert.deepEqual(resumeArgvFor(resume, transcript, dir), {
    argv: ['env', 'CLAUDE_CONFIG_DIR=/Users/example/.claude-example', 'claude', '--resume', id],
    recorded: false,
  });

  const save = (name, argv) =>
    writeFileSync(join(dir, name), JSON.stringify({ entries: [{ session: id, argv }] }));

  save('2026-01-01T00-00-00.json', ['claude', '--model', 'old', '--resume', id]);
  save('2026-01-02T00-00-00.json', ['claude', '--model', 'opus', '--resume', id]);
  assert.deepEqual(resumeArgvFor(resume, null, dir), {
    argv: ['claude', '--model', 'opus', '--resume', id],
    recorded: true,
  });
});

test('a Rex resume opens a window named -zsh without a name', async (t) => {
  const opened = [];
  const shell = makeRexEnv(t, {
    proc: { last_exit: null, foreground: { pid: 999114, name: 'zsh', argv0: '-zsh', cwd: '/tmp' } },
    io: {
      capture: () => `Resume this session with:\nclaude --resume ${id}\n% `,
      cli: (args) => {
        opened.push(args);

        return { block_ids: ['block:9999aaaa-0000-4000-8000-000000000001'] };
      },
    },
  });
  const view = shell.io.view();

  view.windows[0].label = '-zsh';
  shell.io.view = () => view;

  const out = await rexSend(['--resume', shell.addr, 'go on'], {
    io: shell.io,
    liveElsewhere: () => new Map(),
  });

  assert.match(out, /resumed claude/);
  assert.deepEqual(opened[0].slice(0, 4), ['window', 'new', '-s', shell.io.view().session_id]);
});

function makeRexEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'herd-send-rex-'));
  const prevState = process.env.HERD_STATE_DIR;
  const prevReceipt = process.env.HERD_TEST_RECEIPT_MS;

  process.env.HERD_STATE_DIR = join(dir, 'state');
  process.env.HERD_TEST_RECEIPT_MS = '0';
  t.after(() => {
    process.exitCode = 0;

    if (prevState === undefined) {
      delete process.env.HERD_STATE_DIR;
    } else {
      process.env.HERD_STATE_DIR = prevState;
    }

    if (prevReceipt === undefined) {
      delete process.env.HERD_TEST_RECEIPT_MS;
    } else {
      process.env.HERD_TEST_RECEIPT_MS = prevReceipt;
    }

    rmSync(dir, { recursive: true, force: true });
  });

  const S = 'session:5e550001-0000-4000-8000-000000000001';
  const B = 'block:b10c0001-0000-4000-8000-000000000001';
  const keys = [];
  const pastes = [];
  const proc = overrides.proc ?? {
    last_exit: null,
    foreground: { pid: 999111, name: 'claude', argv0: 'claude', cwd: dir },
  };
  const io = {
    sessions: () => [{ session_id: S, label: 'proj' }],
    view: () => ({
      session_id: S,
      label: 'proj',
      windows: [
        {
          window_id: 'window:w1',
          label: 'dev',
          layers: [
            {
              layer_id: 'layer:1',
              blocks: [{ block_id: B, label: 'dev', creator_name: 'com.superlogical.terminal' }],
            },
          ],
        },
      ],
    }),
    process: () => proc,
    argv: () => [proc.foreground?.argv0 ?? 'claude'],
    capture: () => '──────────\n❯ \n──────────\n',
    paste: (_s, _b, body) => pastes.push(body),
    key: (_s, _b, k) => keys.push(k),
    cli: () => ({
      window_id: 'window:w2',
      block_ids: ['block:9999aaaa-0000-4000-8000-000000000001'],
    }),
    self: () => null,
    ...overrides.io,
  };

  return { dir, io, keys, pastes, addr: 'rex:b10c0001' };
}

test('rexSend --lead never presses blind Esc when cursor never entered the agent list', async (t) => {
  const stuck = makeRexEnv(t, {
    io: {
      capture: () => '────────── @w21 ─\n❯ Message @w21…\n──────────\n  ◯ main',
    },
  });
  const out = await rexSend(['--lead', stuck.addr, 'hi'], { io: stuck.io });

  assert.match(out, /refused:.*teammate @w21/);
  assert.deepEqual(stuck.keys, ['[ArrowDown]', '[ArrowDown]', '[ArrowDown]']);
  assert.equal(stuck.pastes.length, 0);

  // When cursor DID enter the list but main was never reached, Esc IS sent once to exit the list.
  const inList = makeRexEnv(t, {
    io: {
      capture: () => '────────── @w21 ─\n❯ Message @w21…\n──────────\n❯ ⏺ w21',
    },
  });

  await rexSend(['--lead', inList.addr, 'hi'], { io: inList.io });
  assert.equal(inList.keys.at(-1), 'esc');
});

test('rexSend allows sessionless codex and antigravity blocks without Claude composer check', async (t) => {
  const codex = makeRexEnv(t, {
    proc: {
      last_exit: null,
      foreground: { pid: 999112, name: 'codex', argv0: 'codex', cwd: '/tmp' },
    },
    io: { capture: () => 'Codex plain screen without Claude rules' },
  });
  const out = await rexSend([codex.addr, 'fix', '--lead', 'bug'], { io: codex.io });

  assert.doesNotMatch(out, /shows no Claude input box/);
  assert.deepEqual(codex.pastes, ['fix --lead bug']);
  assert.deepEqual(codex.keys, ['enter']);

  const agy = makeRexEnv(t, {
    proc: { last_exit: null, foreground: { pid: 999113, name: 'agy', argv0: 'agy', cwd: '/tmp' } },
    io: { capture: () => '1 queued message pending' },
  });
  const agyOut = await rexSend([agy.addr, 'next task'], { io: agy.io });

  assert.match(agyOut, /queued \(agy shows it in its queued messages\)/);
});

test('rexSend refuses multi-line paste when DEC mode 2004 is explicitly off', async (t) => {
  assert.equal(
    bracketedPasteState({ modes: [{ name: 'bracketed_paste', number: 2004, set: false }] }),
    false
  );
  assert.equal(bracketedPasteState({ modes: [{ number: 2004, set: true }] }), true);
  assert.equal(bracketedPasteState({ modes: [] }), null);

  const off = makeRexEnv(t, {
    io: {
      modes: () => ({ modes: [{ name: 'bracketed_paste', number: 2004, set: false }] }),
    },
  });
  const refused = await rexSend([off.addr, 'line1\nline2'], { io: off.io });

  assert.equal(process.exitCode, 1);
  assert.match(refused, /bracketed paste \(DEC mode 2004\) off/);
  assert.equal(off.pastes.length, 0);

  // Single-line send is still permitted when mode 2004 is off.
  process.exitCode = 0;
  await rexSend([off.addr, 'single line'], { io: off.io });
  assert.deepEqual(off.pastes, ['single line']);
});

test('rexSend VT screen allows dim suggestion, refuses real typed draft, and skips Enter on mismatch', async (t) => {
  // Real typed draft (non-dim) is refused before paste.
  const draft = makeRexEnv(t, {
    io: {
      captureVt: () => '──────────\n❯ my unfinished draft\n──────────\n',
    },
  });
  const refused = await rexSend([draft.addr, 'hello'], { io: draft.io });

  assert.equal(process.exitCode, 1);
  assert.match(refused, /unsent draft/);
  assert.equal(draft.pastes.length, 0);

  // Dim suggestion counts as empty, then paste confirms on re-read before Enter.
  let pasted = false;
  const dim = makeRexEnv(t, {
    io: {
      captureVt: () =>
        pasted
          ? '──────────\n❯ hello\x1b[1Cworld\n──────────\n'
          : '──────────\n❯ \x1b[2mTry "run tests"\x1b[22m\n──────────\n',
      paste: () => {
        pasted = true;
      },
    },
  });

  process.exitCode = 0;
  await rexSend([dim.addr, 'hello world'], { io: dim.io });
  assert.deepEqual(dim.keys, ['enter']);

  // Concurrent draft appearing during paste suppresses Enter.
  let wrote = false;
  const race = makeRexEnv(t, {
    io: {
      captureVt: () =>
        wrote ? '──────────\n❯ robin typed hello\n──────────\n' : '──────────\n❯ \n──────────\n',
      paste: () => {
        wrote = true;
      },
    },
  });
  const raceOut = await rexSend([race.addr, 'hello'], { io: race.io });

  assert.equal(process.exitCode, 1);
  assert.match(raceOut, /Enter was not pressed/);
  assert.deepEqual(race.keys, []);
});

test('rexSend honors OSC 7501 program_status (blocked child, error, working -> queued)', async (t) => {
  const blocked = makeRexEnv(t, {
    io: {
      programStatus: () => ({
        records: [
          { state: 'idle', owner: { pid: 999111 } },
          { id: 'sub/1', state: 'blocked', kind: 'permission', owner: { pid: 999111 } },
        ],
      }),
    },
  });
  const blockedOut = await rexSend([blocked.addr, 'go'], { io: blocked.io });

  assert.match(blockedOut, /is blocked \(permission\)/);
  assert.equal(blocked.pastes.length, 0);

  const errored = makeRexEnv(t, {
    io: {
      programStatus: () => ({
        records: [{ state: 'error', msg: 'rate limited', owner: { pid: 999111 } }],
      }),
    },
  });
  const errOut = await rexSend([errored.addr, 'go'], { io: errored.io });

  assert.match(errOut, /error state \(rate limited\)/);
  assert.equal(errored.pastes.length, 0);

  const working = makeRexEnv(t, {
    io: {
      programStatus: () => ({
        records: [{ state: 'working', owner: { pid: 999111 } }],
      }),
    },
  });
  const workOut = await rexSend([working.addr, 'queue me'], { io: working.io });

  assert.match(workOut, /queued \(target was mid-turn\)/);
});

test('rexSend bare-shell refusal quotes resume hint and sessionless inFlight blocks duplicates', async (t) => {
  const shell = makeRexEnv(t, {
    proc: { last_exit: null, foreground: { pid: 999114, name: 'zsh', argv0: '-zsh', cwd: '/tmp' } },
    io: { capture: () => `Resume this session with:\nclaude --model opus --resume ${id}\n% ` },
  });
  const shellOut = await rexSend([shell.addr, 'hi'], { io: shell.io });

  assert.match(shellOut, /herd --backend rex send --resume rex:b10c0001/);

  const fresh = makeRexEnv(t);

  await rexSend([fresh.addr, 'first'], { io: fresh.io });
  const dup = await rexSend([fresh.addr, 'second'], { io: fresh.io });

  assert.equal(process.exitCode, 1);
  assert.match(dup, /still unconfirmed/);
  assert.equal(fresh.pastes.length, 1);
});

test('Rex refuses an expected session it cannot verify before touching the block', async (t) => {
  const fixture = makeRexEnv(t);
  const out = await rexSend(['--expect-session', 'different', fixture.addr, 'hello'], {
    io: fixture.io,
  });

  assert.match(out, /refused.*expected session/);
  assert.deepEqual(fixture.pastes, []);
  assert.deepEqual(fixture.keys, []);
});
