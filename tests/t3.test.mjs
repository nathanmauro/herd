import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call, replayHome, runHerd } from './fixtures/replay-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  foldCopies,
  lastSaid,
  payloadsOf,
  pickProject,
  pickThread,
  shortOf,
  threadLine,
} from '../src/t3.mjs';

const thread = (threadId, updatedAt = '2026-11-23T10:00:00Z', extra = {}) => ({
  threadId,
  updatedAt,
  status: 'idle',
  title: 'a thread',
  ...extra,
});

const UUID = 'face0001-0000-4000-8000-000000000001';
const copyA = thread(`import:claudeAgent:${UUID}`, '2026-11-23T09:00:00Z');
const copyB = thread(`import:claudeAgent_secondary:${UUID}`, '2026-11-23T11:00:00Z');
const native = thread('babe0002-0000-4000-8000-000000000002');
const mcp = thread('mcp:face0003-0000-4000-8000-000000000003');

test('shortOf takes the start of the last id segment', () => {
  assert.equal(shortOf(copyA.threadId), 'face0001');
  assert.equal(shortOf(mcp.threadId), 'face0003');
  assert.equal(shortOf(native.threadId), 'babe0002');
});

test('pickThread finds exact ids and unique short ids', () => {
  const threads = [copyA, copyB, native, mcp];

  assert.equal(pickThread(threads, mcp.threadId).thread, mcp);
  assert.equal(pickThread(threads, 'face0003').thread, mcp);
  assert.equal(pickThread(threads, 'BABE').thread, native);
  assert.match(pickThread(threads, 'ffff').why, /no T3 thread/);
});

test('pickThread reads the newest import copy but makes writers choose', () => {
  const threads = [copyA, copyB, native];

  assert.equal(pickThread(threads, 'face0001').thread, copyB);

  const strict = pickThread(threads, 'face0001', { strict: true });

  assert.equal(strict.thread, undefined);
  assert.match(strict.why, /imported 2 times/);
  assert.match(strict.why, /claudeAgent_secondary/);
});

test('pickThread refuses a prefix shared by different threads', () => {
  const other = thread('face0000-0000-0000-0000-000000000000');

  assert.match(pickThread([copyA, other], 'face').why, /matches 2 threads/);
});

test('foldCopies keeps the first copy and counts the rest', () => {
  const rows = foldCopies([copyB, copyA, native]);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].threadId, copyB.threadId);
  assert.equal(rows[0].copies, 2);
  assert.equal(rows[1].copies, 1);
});

test('pickProject matches by title, prefix, id and path', () => {
  const projects = [
    { id: '10000001-aaaa', title: 'config', workspaceRoot: '/' },
    { id: 'ab123456-aaaa', title: 'atlas', workspaceRoot: '/nowhere/atlas' },
    { id: '20000002-bbbb', title: 'example-project', workspaceRoot: '/nowhere/example' },
    { id: '30000003-cccc', title: 'example-project site', workspaceRoot: '/nowhere/example/site' },
  ];

  assert.equal(pickProject(projects, 'Atlas').project.title, 'atlas');
  assert.equal(pickProject(projects, 'example-project').project.title, 'example-project');
  assert.equal(pickProject(projects, 'ab123456').project.title, 'atlas');
  assert.match(pickProject(projects, 'example').why, /matches 2 projects/);
  assert.match(pickProject(projects, 'zzz').why, /no T3 project/);
  // Any existing path falls inside the project rooted at /.
  assert.equal(pickProject(projects, '/tmp').project.title, 'config');
});

test('lastSaid takes the last non-empty user and assistant text', () => {
  const messages = [
    { role: 'user', text: 'first' },
    { role: 'assistant', text: 'one' },
    { role: 'user', text: 'second' },
    { role: 'assistant', text: '  ' },
  ];

  assert.deepEqual(lastSaid(messages), { asked: 'second', said: 'one' });
  assert.deepEqual(lastSaid([]), { asked: null, said: null });
});

test('threadLine marks working threads and folded imports', () => {
  const now = Date.parse('2026-11-23T11:05:00Z');
  const running = { ...copyB, status: 'running', copies: 2 };

  assert.equal(
    threadLine(running, 'atlas', now),
    'face0001  ▶ running · atlas · a thread · 2 imports · 5m'
  );
  assert.equal(threadLine(native, undefined, now), 'babe0002  idle · ? · a thread · 1h');
});

test('payloadsOf reads plain JSON and SSE bodies', () => {
  assert.deepEqual(payloadsOf('{"id":1}', 'application/json'), [{ id: 1 }]);
  assert.deepEqual(payloadsOf('', 'application/json'), []);
  assert.deepEqual(payloadsOf('event: message\ndata: {"id":2}\n\n', 'text/event-stream'), [
    { id: 2 },
  ]);
});

test('a T3 send cannot use an earlier copy of the text as its receipt', (t) => {
  const env = replayHome(t);
  const home = join(env.home, '.t3');
  const runtime = { pid: process.pid, origin: 'https://example.invalid' };
  const old = { id: 'old', role: 'user', text: 'go' };
  const sent = { messageId: 'new', delivery: 'queued' };

  mkdirSync(join(home, 'userdata'), { recursive: true });
  writeFileSync(join(home, 'userdata/server-runtime.json'), JSON.stringify(runtime));

  function send(messages) {
    const calls = [
      call('t3', ['thread', 'send', UUID, '-', '--json'], sent),
      call('t3', ['thread', 'show', UUID, '--messages', '20', '--json'], { messages }),
    ];
    const result = runHerd(
      env,
      ['--backend', 't3', 'send', 't3:' + UUID, '--', 'go'],
      { calls },
      { T3_BIN: join(env.bin, 't3') }
    );

    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.calls.filter((c) => c[2] === 'send').length, 1);

    return result.stdout;
  }

  assert.match(send([old]), /unconfirmed/);
  assert.match(send([old, { ...old, text: 'wait' }]), /unconfirmed/);
  assert.match(send([{ ...old, id: 'new' }]), /queued, in the thread/);
});
