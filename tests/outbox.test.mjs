import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// The outbox reads HERD_STATE_DIR on every call, so each test gets its own.
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herd-outbox-'));

  process.env.HERD_STATE_DIR = join(dir, 'state');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  return dir;
}

const outbox = await import('../src/outbox.mjs');
const { backfill, sendsInCommand } = await import('../src/backfill.mjs');
const { ambientVerify, probeHerdr, probeOf, resendCommand } = await import('../src/sends.mjs');

test('a stopped drainer never types a held message twice', (t) => {
  const home = scratch(t);
  const text = 'keep this '.repeat(7000);
  const id = outbox.record({ target: 't7', text });

  outbox.mark(id, 'held', 'dialog open');

  // Stop just as the transport takes the text, before it returns a receipt.
  const held = new URL('../src/held.mjs', import.meta.url);
  const script = `
    import { drainOnce } from '${held}';
    await drainOnce((file, [command]) => {
      if (command === 'send') {
        process.exit(74);
      }

      return JSON.stringify({ address: 't7', state: 'live', text: '' });
    });
  `;
  const run = () =>
    spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { HOME: home, TMPDIR: home, HERD_STATE_DIR: outbox.stateDir() },
      encoding: 'utf8',
    });
  const first = run();

  assert.equal(first.status, 74, first.stderr);
  assert.equal(run().status, 0, 'the next drainer attempted delivery again');
  const [entry] = outbox.sends();

  assert.equal(entry.state, 'sent');
  assert.match(entry.evidence, /unconfirmed/);
  assert.equal(outbox.textOfSend(id), text);
  assert.equal(outbox.claimHeld(id, {}), false, 'a stale drainer cannot claim the same send');
});

test('cancellation wins on either side of a racing hold row', (t) => {
  scratch(t);

  for (const order of ['ack first', 'hold first', 'already failed']) {
    const id = outbox.record({ target: 't7', text: order });

    outbox.mark(id, 'held', 'dialog open');
    assert.ok(outbox.claimHeld(id, {}));

    if (order === 'ack first') {
      outbox.ack(id);
    } else if (order === 'already failed') {
      outbox.mark(id, 'failed', 'cancelled by another process');
    }

    outbox.mark(id, 'held', 'dialog reopened');

    if (order === 'hold first') {
      outbox.ack(id);
    }

    const send = outbox.sends().at(-1);

    assert.equal(send.state, 'failed', order);
    assert.equal(send.refused, true, order);
    assert.match(send.evidence, /cancelled; nothing was typed/, order);
    assert.equal(outbox.claimHeld(id, {}), false, order);
  }
});

test('the hc envelope is unwrapped before comparing', () => {
  assert.ok(
    outbox.sameText('<hc from="t18">From Bosun: do the thing</hc>', 'From Bosun: do the thing')
  );
  assert.ok(outbox.sameText('<hc from="t9 brain" reach="x">a\n  b</hc>', 'a b'));
  assert.ok(
    !outbox.sameText(
      '<hc from="t18">From Bosun: do the other thing</hc>',
      'From Bosun: do the thing'
    )
  );
});

test('a backfilled text with an unexpanded part matches its literal pieces in order', () => {
  const text = `context-guard switched it at ${outbox.HOLE}. Gap: agent teams`;

  assert.ok(outbox.sameText('context-guard switched it at 12:05. Gap: agent teams', text));
  assert.ok(!outbox.sameText('Gap: agent teams. context-guard switched it at 12:05', text));
});

test('Claude mid-turn rows: enqueue is queued, the queued_command attachment is accepted', () => {
  const enqueue = { type: 'queue-operation', operation: 'enqueue', content: 'hello there' };
  const attached = {
    type: 'attachment',
    attachment: { type: 'queued_command', prompt: '<hc from="t1">hello there</hc>' },
  };

  assert.deepEqual(outbox.intakeOf(enqueue, 'claude'), { kind: 'queued', text: 'hello there' });
  assert.equal(outbox.intakeOf(attached, 'claude').kind, 'accepted');
});

test('a queued send becomes accepted when its turn lands, and stays accepted', (t) => {
  const dir = scratch(t);
  const transcript = join(dir, 'session.jsonl');
  const at = new Date().toISOString();
  const text = 'From Bosun: please pick this up after your current turn';

  writeFileSync(
    transcript,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'old' } })}\n`
  );

  const id = outbox.record({
    target: 't7',
    program: 'claude',
    transcript,
    offset: 0,
    text,
  });

  outbox.mark(id, 'queued', 'target was mid-turn');
  assert.deepEqual(outbox.verifyPending(), []);

  const row = {
    type: 'user',
    timestamp: at,
    message: { role: 'user', content: `<hc from="t1">${text}</hc>` },
  };

  appendFileSync(transcript, `${JSON.stringify(row)}\n`);

  const changed = outbox.verifyPending();

  assert.equal(changed.length, 1);
  assert.equal(changed[0].state, 'accepted');

  outbox.mark(id, 'lost', 'a late verifier must not undo a receipt');
  assert.equal(outbox.sends().find((s) => s.id === id).state, 'accepted');
});

test('a pending send whose pane dropped to a shell that threw a parse error is failed', (t) => {
  scratch(t);

  const id = outbox.record({ target: 't7', program: 'claude', text: 'x' }, Date.now() - 60000);
  const probe = () => ({ shell: true, screen: "zsh: parse error near `\\n'" });

  outbox.verifyPending({ probe, all: outbox.sends() });
  assert.equal(outbox.sends().find((s) => s.id === id).state, 'failed');
});

test('a send with no receipt past the timeout is lost', (t) => {
  scratch(t);

  const id = outbox.record(
    { target: 't7', program: 'claude', text: 'never seen' },
    Date.now() - 3600e3
  );

  outbox.verifyPending({ probe: () => ({ shell: false }) });

  const send = outbox.sends().find((s) => s.id === id);

  assert.equal(send.state, 'lost');
  assert.match(send.evidence, /no receipt in any transcript/);
});

test('backfill reads herd send words: quotes, variables, heredoc files and $(cat)', () => {
  const command = [
    'S=/tmp/does-not-exist-herd',
    "cat > $S/ask.txt <<'EOF'",
    'From Bosun: the long ask',
    'with two lines',
    'EOF',
    'herd send t27 "$(cat $S/ask.txt)" 2>&1 | tail -1; sleep 3',
    `herd send --lead t28 'single quoted' && herd send t29 "say \\"hi\\" at $(date +%H:%M)"`,
    'echo "not a send: herd send t9 x"',
  ].join('\n');

  assert.deepEqual(sendsInCommand(command), [
    { target: 't27', text: 'From Bosun: the long ask\nwith two lines', flags: [] },
    { target: 't28', text: 'single quoted', flags: ['--lead'] },
    { target: 't29', text: `say "hi" at ${outbox.HOLE}`, flags: [] },
  ]);
});

test('backfill skips sends to a loop variable and help calls', () => {
  assert.deepEqual(sendsInCommand('for t in t1 t2; do herd send $t "hi"; done'), []);
  assert.deepEqual(sendsInCommand('herd send --help 2>&1 | head'), []);
});

test('two identical sends need two turns: one row confirms only one send', (t) => {
  const dir = scratch(t);
  const transcript = join(dir, 'session.jsonl');
  const text = 'continue with the plan';

  writeFileSync(transcript, '');

  const first = outbox.record({ target: 't7', program: 'claude', transcript, offset: 0, text });
  const second = outbox.record({ target: 't7', program: 'claude', transcript, offset: 0, text });
  const turn = (uuid) => ({
    type: 'user',
    uuid,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: text },
  });

  appendFileSync(transcript, `${JSON.stringify(turn('u1'))}\n`);
  outbox.verifyPending();

  const states = () => outbox.sends().map((s) => [s.id, s.state]);

  assert.deepEqual(states(), [
    [first, 'accepted'],
    [second, 'sent'],
  ]);

  appendFileSync(transcript, `${JSON.stringify(turn('u2'))}\n`);
  outbox.verifyPending();
  assert.deepEqual(states(), [
    [first, 'accepted'],
    [second, 'accepted'],
  ]);
});

test("the global check credits only a turn in the sender's own envelope", () => {
  const index = [
    {
      kind: 'accepted',
      text: '<hc from="t2">fan-out text</hc>',
      at: Date.now(),
      key: 'a',
      path: 'b',
    },
  ];

  assert.equal(outbox.receiptAnywhere('fan-out text', Date.now() - 1000, index, null, 't1'), null);
  assert.equal(
    outbox.receiptAnywhere('fan-out text', Date.now() - 1000, index, null, 't2').key,
    'a'
  );
});

test('probeHerdr is tri-state: live ok, not_found/ended gone, unreachable/timeout/bad JSON null', () => {
  const err = (status, stderr, code) =>
    Object.assign(new Error(stderr || code || 'failed'), { status, stderr, code });

  const live = () => JSON.stringify({ address: 't7', state: 'live', foreground: { pid: 1 } });

  assert.equal(probeHerdr('t7', live).ok, true);
  assert.equal(probeHerdr('t7', live).detail.address, 't7');

  const ended = () => JSON.stringify({ address: 't7', state: 'finished' });

  assert.deepEqual(probeHerdr('t7', ended), { gone: true });

  const notFound = () => {
    throw err(3, JSON.stringify({ error: { kind: 'not_found', message: 'no terminal "t7"' } }));
  };

  assert.deepEqual(probeHerdr('t7', notFound), { gone: true });

  const unavailable = () => {
    throw err(5, JSON.stringify({ error: { kind: 'unavailable', message: 'core down' } }));
  };

  assert.equal(probeHerdr('t7', unavailable), null);
  assert.equal(
    probeHerdr('t7', () => {
      throw err(null, '', 'ENOENT');
    }),
    null
  );
  assert.equal(
    probeHerdr('t7', () => {
      throw err(124, '', 'ETIMEDOUT');
    }),
    null
  );
  assert.equal(
    probeHerdr('t7', () => {
      throw err(3, 'non-json wrapper crash');
    }),
    null
  );
  assert.equal(
    probeHerdr('t7', () => 'not json'),
    null
  );
  assert.equal(
    probeHerdr('t7', () => 'null'),
    null
  );
});

test('unreachable hc leaves pending Herdr sends untouched during verifyPending and ambientVerify', (t) => {
  scratch(t);

  const id = outbox.record(
    { target: 't7', program: 'claude', text: 'still waiting' },
    Date.now() - 120 * 1000
  );

  const hcDown = () => {
    throw Object.assign(new Error('core down'), {
      status: 5,
      stderr: JSON.stringify({ error: { kind: 'unavailable', message: 'core stopped' } }),
    });
  };

  assert.deepEqual(outbox.verifyPending({ probe: probeOf(hcDown) }), []);
  assert.equal(outbox.sends().find((s) => s.id === id).state, 'sent');

  ambientVerify(hcDown);
  assert.equal(outbox.sends().find((s) => s.id === id).state, 'sent');

  const hcNotFound = () => {
    throw Object.assign(new Error('missing'), {
      status: 3,
      stderr: JSON.stringify({ error: { kind: 'not_found', message: 'no terminal "t7"' } }),
    });
  };

  outbox.verifyPending({ probe: probeOf(hcNotFound) });
  assert.equal(outbox.sends().find((s) => s.id === id).state, 'lost');
});

test('probeOf handles Rex tri-state safely (gone, shell, unreachable/throw/async -> null)', (t) => {
  scratch(t);

  const id = outbox.record(
    { backend: 'rex', target: 'rex:b10c0001', program: 'claude', text: 'rex pending' },
    Date.now() - 120 * 1000
  );
  const entry = outbox.sends().find((s) => s.id === id);

  const noopRun = () => {
    throw new Error('hc must not be called for rex sends');
  };

  assert.equal(probeOf(noopRun, { rexProbe: () => null })(entry), null);
  assert.equal(
    probeOf(noopRun, {
      rexProbe: () => {
        throw new Error('BackendDown');
      },
    })(entry),
    null
  );
  assert.equal(probeOf(noopRun, { rexProbe: async () => ({ gone: true }) })(entry), null);
  assert.deepEqual(probeOf(noopRun, { rexProbe: () => ({ gone: true }) })(entry), { gone: true });

  const shellProbe = probeOf(noopRun, {
    rexProbe: () => ({
      ok: true,
      session: 's1',
      block: 'b1',
      detail: { foreground: { argv: ['-zsh'] } },
    }),
    rexIo: { capture: () => 'line1\nzsh: command not found: foo' },
  });

  assert.deepEqual(shellProbe(entry), {
    shell: true,
    screen: 'line1\nzsh: command not found: foo',
  });

  // Unreachable Rex keeps pending Rex send untouched.
  outbox.verifyPending({ probe: probeOf(noopRun, { rexProbe: () => null }) });
  assert.equal(outbox.sends().find((s) => s.id === id).state, 'sent');
});

test('resendCommand supports Rex sends, parses --to before <id>, and preserves backend hints', async (t) => {
  scratch(t);
  t.after(() => {
    process.exitCode = 0;
  });

  const noopRun = () => {
    throw Object.assign(new Error('down'), {
      status: 5,
      stderr: JSON.stringify({ error: { kind: 'unavailable' } }),
    });
  };

  const missing = await resendCommand(['s-missing'], noopRun, {
    backend: 'rex',
    rexProbe: () => null,
  });

  assert.match(missing, /herd --backend rex sends --all/);
  assert.equal(process.exitCode, 1);

  process.exitCode = 0;
  const id = outbox.record({
    backend: 'rex',
    target: 'rex:1111aaaa',
    program: 'claude',
    text: 'retry this prompt',
  });
  let seen = null;
  let resendEnv = null;
  const out = await resendCommand(['--to', 'rex:2222bbbb', '--lead', id], noopRun, {
    backend: 'rex',
    rexProbe: () => null,
    sendFn: async (argv) => {
      seen = argv;
      resendEnv = process.env.HERD_RESEND_OF;

      return 'resent ok';
    },
  });

  assert.equal(out, 'resent ok');
  assert.deepEqual(seen, ['--lead', 'rex:2222bbbb', '--', 'retry this prompt']);
  assert.equal(resendEnv, id);
  assert.equal(process.env.HERD_RESEND_OF, undefined);

  // --to=<target> form also works before <id>.
  seen = null;
  await resendCommand(['--to=rex:3333cccc', id], noopRun, {
    backend: 'rex',
    rexProbe: () => null,
    sendFn: async (argv) => {
      seen = argv;

      return 'ok';
    },
  });
  assert.deepEqual(seen, ['rex:3333cccc', '--', 'retry this prompt']);

  // Wrong active backend refuses with exit 6 and --backend rex hint.
  const wrongBackend = await resendCommand([id], noopRun, {
    backend: 'herdr',
    rexProbe: () => null,
  });

  assert.equal(process.exitCode, 6);
  assert.match(wrongBackend, /herd --backend rex resend/);

  // Cross-backend --to refuses with exit 6.
  process.exitCode = 0;
  const wrongTarget = await resendCommand([id, '--to', 't7'], noopRun, {
    backend: 'rex',
    rexProbe: () => null,
  });

  assert.equal(process.exitCode, 6);
  assert.match(wrongTarget, /t7 is a herdr address/);

  // Missing --to value returns usage with exit 2.
  process.exitCode = 0;
  const badTo = await resendCommand([id, '--to'], noopRun, {
    backend: 'rex',
    rexProbe: () => null,
  });

  assert.equal(process.exitCode, 2);
  assert.match(badTo, /^usage: herd resend/);

  // Unsupported backend (t3) still exits 4.
  process.exitCode = 0;
  const t3Id = outbox.record({ backend: 't3', target: 't3:abcd1234', text: 'hi' });
  const t3Out = await resendCommand([t3Id], noopRun, { rexProbe: () => null });

  assert.equal(process.exitCode, 4);
  assert.match(t3Out, /not yet built for t3/);
});

test('outbox global receipt matching skips hc envelope requirement for Rex and blocks fan-out cross-credit', (t) => {
  const dir = scratch(t);
  const now = Date.now();
  const enveloped = {
    kind: 'accepted',
    text: '<hc from="t2">same prompt</hc>',
    at: now,
    key: 'env-1',
    path: join(dir, 'a.jsonl'),
  };
  const plain = {
    kind: 'accepted',
    text: 'same prompt',
    at: now,
    key: 'plain-1',
    path: join(dir, 'b.jsonl'),
  };

  assert.equal(
    outbox.receiptAnywhere('same prompt', now - 1000, [enveloped], null, null, {
      unwrappedOnly: true,
    }),
    null
  );
  assert.equal(
    outbox.receiptAnywhere('same prompt', now - 1000, [enveloped, plain], null, null, {
      unwrappedOnly: true,
    }).key,
    'plain-1'
  );
  assert.equal(
    outbox.receiptAnywhere('same prompt', now - 1000, [plain], null, null, {
      onlyPaths: new Set([join(dir, 'a.jsonl')]),
    }),
    null
  );

  // Two identical Rex fan-out sends: transcript B gets the turn, transcript A stays empty.
  const tA = join(dir, 'a.jsonl');
  const tB = join(dir, 'b.jsonl');
  const old = now - 3600 * 1000;

  writeFileSync(tA, '');
  writeFileSync(
    tB,
    `${JSON.stringify({
      type: 'user',
      uuid: 'u-b',
      timestamp: new Date(old + 1000).toISOString(),
      message: { role: 'user', content: 'fanout go' },
    })}\n`
  );

  const idA = outbox.record(
    {
      backend: 'rex',
      from: { terminal: 'rex:00001111', session: null },
      target: 'rex:aaaa1111',
      program: 'claude',
      transcript: tA,
      offset: 0,
      text: 'fanout go',
    },
    old
  );
  const idB = outbox.record(
    {
      backend: 'rex',
      from: { terminal: 'rex:00001111', session: null },
      target: 'rex:bbbb2222',
      program: 'claude',
      transcript: tB,
      offset: 0,
      text: 'fanout go',
    },
    old + 500
  );

  outbox.verifyPending({ now });

  const byId = new Map(outbox.sends().map((s) => [s.id, s.state]));

  assert.equal(byId.get(idA), 'lost');
  assert.equal(byId.get(idB), 'accepted');
});

test('backfill parses herd --backend rex send, keeps flags inside text, and records backend', (t) => {
  const dir = scratch(t);
  const command = [
    'herd --backend rex send rex:abcd1234 "hello rex"',
    'herd --backend=rex send --lead rex:efef5678 "mention --resume inside"',
    'herd send rex:99990000 "inferred rex"',
  ].join(' && ');

  assert.deepEqual(sendsInCommand(command), [
    { target: 'rex:abcd1234', text: 'hello rex', flags: [], backend: 'rex' },
    {
      target: 'rex:efef5678',
      text: 'mention --resume inside',
      flags: ['--lead'],
      backend: 'rex',
    },
    { target: 'rex:99990000', text: 'inferred rex', flags: [], backend: 'rex' },
  ]);

  const log = join(dir, 'sender.jsonl');
  const at = new Date().toISOString();
  const rows = [
    {
      timestamp: at,
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_0123456789abcdef',
            name: 'Bash',
            input: { command: 'herd --backend rex send rex:abcd1234 "backfill rex msg"' },
          },
        ],
      },
    },
  ];

  writeFileSync(log, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

  const report = backfill([log], Date.now() - 60 * 1000);

  assert.equal(report.length, 1);
  assert.equal(outbox.sends()[0].backend, 'rex');
});
