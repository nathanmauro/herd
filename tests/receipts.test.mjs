import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  intakeOf,
  intakesIn,
  mark,
  receiptIn,
  record,
  sends,
  textOfSend,
  untypedBy,
} from '../src/outbox.mjs';
import { foldResent } from '../src/sends.mjs';

const since = Date.UTC(2025, 0, 10);
const text = 'Check the orbit';
const message = '<hc from="t1">' + text + '</hc>';
const stamp = (delay) => new Date(since + delay).toISOString();

function codexRows(delay) {
  return [
    {
      timestamp: stamp(0),
      type: 'event_msg',
      payload: { type: 'user_message', message },
    },
    {
      timestamp: stamp(delay),
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: message }],
      },
    },
  ].map((row) => JSON.stringify(row));
}

test('a queued image and prompt count once when Claude consumes the queue', () => {
  const rows = [
    { type: 'queue-operation', operation: 'enqueue', timestamp: stamp(0), content: text },
    { type: 'queue-operation', operation: 'remove', timestamp: stamp(8000), content: text },
    {
      type: 'attachment',
      uuid: 'turn-1',
      timestamp: stamp(0),
      attachment: {
        type: 'queued_command',
        prompt: [{ type: 'image' }, { type: 'text', text }],
      },
    },
  ].map((row) => JSON.stringify(row));
  const [queued, removed, attached] = intakesIn(rows);

  assert.equal(queued.kind, 'queued');
  assert.equal(removed.key, attached.key);
  assert.equal(receiptIn(rows, { text, since }).key, 'turn-1');
  assert.equal(receiptIn(rows, { text, since, used: new Set(['turn-1']) }).kind, 'queued');
});

test('pulling a message back into the editor gives no delivery receipt', () => {
  assert.equal(intakeOf({ type: 'queue-operation', operation: 'popAll', content: text }), null);
});

test('paired Codex records cannot confirm a second send or credit another sender', () => {
  const lines = codexRows(40);
  const first = receiptIn(lines, { text, since, from: 't1' });

  assert.equal(first.kind, 'accepted');
  assert.equal(receiptIn(lines, { text, since, used: new Set([first.key]) }), null);
  assert.equal(receiptIn(lines, { text, since, from: 't2' }), null);
});

test('a later, identical Codex message still has its own receipt', () => {
  const lines = codexRows(10000);
  const keys = intakesIn(lines).map((entry) => entry.key);

  assert.equal(new Set(keys).size, 2);
  assert.equal(receiptIn(lines, { text, since, used: new Set([keys[0]]) }).key, keys[1]);
});

test('completed Codex turns ignore non-text parts and inherited messages', () => {
  const row = {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: { type: 'UserMessage', content: [{ type: 'image' }, { type: 'text', text }] },
    },
  };

  assert.equal(intakeOf(row).text, text);
  assert.equal(intakeOf({ ...row, metadata: { inherited_user_message: true } }), null);
});

test('a structured refusal is definitive, a transport timeout is ambiguous', () => {
  const error = { kind: 'blocked', message: 'modal open', hint: 'close it or --force' };
  const refused = untypedBy('warning\n' + JSON.stringify({ error }));

  assert.match(refused, /nothing was typed/);
  assert.doesNotMatch(refused, /--force/);
  assert.equal(untypedBy('ETIMEDOUT'), null);
});

test('a refused send stays failed even if a later receipt has the same text', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'herd-log-'));
  const state = join(home, 'state');
  const previous = process.env.HERD_STATE_DIR;

  process.env.HERD_STATE_DIR = state;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.HERD_STATE_DIR;
    } else {
      process.env.HERD_STATE_DIR = previous;
    }

    rmSync(home, { recursive: true, force: true });
  });

  const id = record({ text, target: 't1', refused: true });

  mark(id, 'failed', 'refused');
  mark(id, 'accepted', 'later turn');
  assert.equal(sends()[0].state, 'failed');
  assert.equal(textOfSend(id), text);

  for (const path of ['texts', 'texts/' + id + '.txt', 'sends.jsonl']) {
    assert.equal(statSync(join(state, path)).mode & 0o077, 0, path);
  }
});

test('a reused address only settles an earlier problem through an explicit resend', () => {
  const first = { id: 'a', sha: 'same', target: 't1', session: 'one', at: stamp(0), state: 'lost' };
  const later = { ...first, id: 'b', session: 'two', state: 'accepted', at: stamp(8000) };

  assert.deepEqual(foldResent([first], [first, later]).rows, [first]);

  const retry = { ...later, resendOf: first.id };

  assert.deepEqual(foldResent([first], [first, retry]).folded, [{ by: 'b', ids: ['a'] }]);
});
