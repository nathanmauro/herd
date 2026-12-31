#!/usr/bin/env node
// Only the test's scratch transcript and mutation log are visible to this hc stand-in.
const fs = require('node:fs');
const { execFileSync, spawn } = require('node:child_process');
const [command, ...args] = process.argv.slice(2);
const { MODE, LOG, ROW, TRANSCRIPT, PROGRAM, SESSION } = process.env;

if (command === 'append') {
  setTimeout(() => fs.appendFileSync(TRANSCRIPT, ROW), 350);
} else if (command === 'get') {
  const programs = {
    claude: ['claude'],
    codex: ['codex', 'resume', SESSION],
    agy: ['agy', '--conversation', SESSION],
  };
  const pid = MODE === 'changed' && fs.existsSync(LOG) ? 32 : 31;
  const foreground = { pid, argv: programs[PROGRAM], cwd: '/fixture' };

  if (MODE === 'shell') {
    const shell = { pid: 40, argv: ['/bin/zsh', '-li'], cwd: '/fixture' };
    const argv = ['/bin/zsh', '-lic', 'x', '/bin/zsh', 'claude', '--model', 'm', 'first task'];

    console.log(JSON.stringify({ address: 't7', state: 'live', argv, foreground: shell }));
  } else if (MODE === 'picker' || MODE === 'picker-race') {
    // The picker closes when the test creates FREE; picker-race reopens it before the send.
    const open = MODE === 'picker' && !fs.existsSync(process.env.FREE);
    const status = open ? { state: 'blocked', kind: 'question' } : { state: 'idle' };

    console.log(JSON.stringify({ address: 't7', state: 'live', foreground, status }));
  } else {
    console.log(JSON.stringify({ address: 't7', foreground }));
  }
} else if (command === 'read' && MODE === 'shell') {
  const screen =
    'Resume this session with:\nclaude --model m --resume ' + SESSION + '\n\nfixture ❯';

  console.log(JSON.stringify({ text: screen, how: 'screen' }));
} else if (command === 'run') {
  fs.appendFileSync(LOG, JSON.stringify([command, ...args]) + '\n');
  fs.appendFileSync(TRANSCRIPT, ROW);
  console.log(JSON.stringify({ address: 't8', state: 'live' }));
} else if (command === 'read' && MODE === 'teammate-lead') {
  const keys = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
  const downs = (keys.match(/"down"/g) || []).length;
  let screen = '────────── @w21-seg-6 ─\n❯ Message @w21-seg-6…\n──────────\n  ◯ main';

  if (keys.includes('"esc"')) {
    screen = '──────────\n❯ \n──────────\n  ⏺ main\n  ◯ w21-seg-6';
  } else if (downs >= 2) {
    screen = '────────── @w21-seg-6 ─\n❯ Message @w21-seg-6…\n──────────\n❯ ◯ main\n  ⏺ w21-seg-6';
  }

  console.log(JSON.stringify({ text: screen, how: 'screen' }));
} else if (command === 'read' && MODE === 'teammate') {
  const screen = '────────── @w21-seg-6 ─\n❯ Message @w21-seg-6…\n───────\n  ◯ main\n  ⏺ w21-seg-6';

  console.log(JSON.stringify({ text: screen, how: 'screen' }));
} else if (command === 'read') {
  console.log(JSON.stringify({ text: '───────\n❯ --check this handoff\n───────', how: 'screen' }));
} else {
  fs.appendFileSync(LOG, JSON.stringify([command, ...args]) + '\n');

  // The envelope's sender: hc reads it from the calling pane's HC_TERMINAL_ID.
  if (process.env.FROM_LOG) {
    fs.appendFileSync(process.env.FROM_LOG, `${process.env.HC_TERMINAL_ID ?? ''}\n`);
  }

  if (command === 'keys') {
    process.exit(0);
  }

  if (command !== 'send') {
    process.exit(73);
  }

  // Cancel after the drainer has claimed the message, before hc gives its verdict.
  if (process.env.ACK_DURING_SEND) {
    const args = [process.env.TEST_HERD, 'sends', '--ack', process.env.ACK_DURING_SEND];

    fs.writeFileSync(LOG + '.ack', execFileSync(process.execPath, args));
  }

  // hc's own refusal when the target shows a dialog: nothing typed unless --force.
  const picker = MODE === 'picker-race' || (MODE === 'picker' && !fs.existsSync(process.env.FREE));

  if ((MODE === 'blocked' || picker) && !args.includes('--force')) {
    const error = {
      hint: 'typing would answer its dialog; read its screen first (hc read t7), or --force',
      kind: 'blocked',
      message: 't7 is blocked (question)',
    };

    console.error(JSON.stringify({ error }));
    process.exit(1);
  }

  if (MODE === 'blocked' || MODE === 'picker') {
    fs.appendFileSync(TRANSCRIPT, ROW);
  }

  if (MODE === 'delayed') {
    const child = spawn(process.execPath, [__filename, 'append'], {
      stdio: 'ignore',
      detached: true,
    });

    child.unref();
  }

  if (['timeout-received', 'changed', 'stale', 'wrapped'].includes(MODE)) {
    fs.appendFileSync(TRANSCRIPT, ROW);
  }

  if (MODE.startsWith('timeout')) {
    console.error('transport timed out');
    process.exit(124);
  }

  console.log(JSON.stringify({ turn: 4, status: 'idle', started: MODE === 'busy' }));
}
