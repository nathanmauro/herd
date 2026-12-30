import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeSessionOf, t3Commands } from '../src/commands-t3.mjs';
import { T3Down } from '../src/t3.mjs';
import { replayHome, runHerd } from './fixtures/replay-env.mjs';

const SID = 'f0000000-0000-4000-8000-000000000000';
const IMPORTED = `import:claudeAgent_sd:${SID}`;

function fakes({ live = new Map(), threadId = 'thread-native-1' } = {}) {
  const calls = [];
  const io = {
    rows: async () => [
      {
        threadId: 'abcd1234-ffff',
        status: 'running',
        title: 'ship it',
        updatedAt: new Date().toISOString(),
        projectTitle: 'atlas',
      },
    ],
    threadOf: async () => threadId,
    last: async (argv) => (calls.push(['last', argv]), 'last out'),
    read: async (argv) => (calls.push(['read', argv]), 'user: hi'),
    send: async (argv) => (calls.push(['send', argv]), 'abcd1234: accepted, in the thread'),
    start: async (argv) => (calls.push(['start', argv]), 'started'),
  };
  const shared = {
    flags: (argv) => ({
      has: (f) => argv.includes(f),
      rest: argv.filter((a) => !a.startsWith('--')),
    }),
    liveElsewhere: () => live,
    deep: (argv, sessionFor) => `deep ${sessionFor(argv[0]).id}`,
  };

  return { io, shared, calls };
}

test('an imported thread names the Claude session it resumes; a native one none', () => {
  assert.equal(claudeSessionOf(IMPORTED), SID);
  assert.equal(claudeSessionOf('import:codex:019a'), null);
  assert.equal(claudeSessionOf('thread-native-1'), null);
});

test('ls on t3 prints t3: addresses', async () => {
  const { io, shared } = fakes();
  const out = await t3Commands(shared, io).ls([]);

  assert.match(out, /^latest 1 T3 threads\nt3:abcd1234  ▶ running · atlas · ship it · now$/);
});

test('last and read take the t3: prefix off; read says it is messages, not a screen', async () => {
  const { io, shared, calls } = fakes();
  const commands = t3Commands(shared, io);

  await commands.last(['t3:abcd1234', '--long']);
  assert.match(
    await commands.read(['t3:abcd1234', '4']),
    /^\(T3 has no screen: its last messages\)\n/
  );
  assert.deepEqual(calls, [
    ['last', ['abcd1234', '--long']],
    ['read', ['abcd1234', '4']],
  ]);
});

test('send on t3 goes to the full thread id; an imported session live elsewhere refuses', async () => {
  const ok = fakes({ threadId: IMPORTED });

  await t3Commands(ok.shared, ok.io).send(['t3:f0000000', 'go', 'on']);
  assert.deepEqual(ok.calls, [['send', [IMPORTED, 'go', 'on']]]);

  const busy = fakes({ threadId: IMPORTED, live: new Map([[SID, 4242]]) });

  await assert.rejects(t3Commands(busy.shared, busy.io).send(['t3:f0000000', 'go']), {
    message: /live in process 4242; a T3 send would start a second writer/,
  });
  assert.deepEqual(busy.calls, []);
});

test('send --lead and --resume are not supported on t3', async () => {
  const { io, shared } = fakes();

  await assert.rejects(t3Commands(shared, io).send(['--lead', 't3:a', 'x']), {
    message: /herd send --lead: not supported on t3/,
  });
});

test('deep on t3 reads an imported Claude thread, refuses a native one', async () => {
  const imported = fakes({ threadId: IMPORTED });

  assert.equal(await t3Commands(imported.shared, imported.io).deep(['t3:f0000000']), `deep ${SID}`);

  const native = fakes();

  await assert.rejects(t3Commands(native.shared, native.io).deep(['t3:abcd1234']), {
    message: /not supported on t3 \(a native T3 thread/,
  });
});

test('T3 not running is a backend error, never an empty list', async () => {
  const { io, shared } = fakes();

  io.rows = async () => {
    throw new T3Down('T3 Code is not running');
  };

  await assert.rejects(t3Commands(shared, io).ls([]), (e) => {
    assert.equal(e.code, 5);
    assert.match(e.message, /t3 is not running or unreadable \(T3 Code is not running\)/);

    return true;
  });
});

test('ops T3 has no equivalent for refuse with exit 3 and call nothing', (t) => {
  const env = replayHome(t);

  for (const argv of [['focus', 't3:abcd1234'], ['snapshot'], ['restore'], ['resend', 'x']]) {
    const out = runHerd(env, ['--backend', 't3', ...argv], { calls: [] });

    assert.equal(out.status, 3, `${argv[0]}: ${out.stdout}`);
    assert.match(out.stdout, new RegExp(`^herd ${argv[0]}: not supported on t3 \\(`));
    assert.deepEqual(out.calls, []);
  }

  const away = runHerd(env, ['--backend', 't3', 'away', 't3:abcd1234'], { calls: [] });

  assert.equal(away.status, 4);
  assert.match(away.stdout, /herd away: not yet built for t3/);
});

test('T3 refuses unsupported guards and keeps literal message text intact', async () => {
  const { io, shared, calls } = fakes();
  const commands = t3Commands(shared, io);

  await assert.rejects(commands.send(['--expect-session', 'id', 't3:a', 'hi']), {
    code: 3,
  });
  assert.deepEqual(calls, []);
  await commands.send(['t3:a', '--', '--lead', 'is text']);
  assert.deepEqual(calls, [['send', ['thread-native-1', '--lead', 'is text']]]);
});

test('a bare t3: cannot select the only thread for a send', async () => {
  const { io, shared, calls } = fakes();

  await assert.rejects(t3Commands(shared, io).send(['t3:', '--', 'hello']), { code: 2 });
  assert.deepEqual(calls, []);
});
