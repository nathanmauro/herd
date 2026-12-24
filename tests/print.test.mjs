import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lineOf, tidyLines } from '../src/fleet.mjs';
import { oneLine, printable } from '../src/print.mjs';

const herd = fileURLToPath(new URL('../src/herd.mjs', import.meta.url));
const id = '00000000-0000-4000-8000-00000000000a';

// Sets the clipboard, sets the window title, clears the screen.
const ESCAPES = '\x1b]52;c;aGVsbG8=\x07\x1b]0;fake\x07\x1b[2J\x9b2J';
const FORGED = 't9  work / build  done  ->  closed';
const TAB = `build${ESCAPES}\x7f\u202e\n  ${FORGED}`;

const CONTROL = /(?![\n\t])\p{Cc}/u;

const isForged = (text) => text.split('\n').some((line) => line.trim() === FORGED);

/** A scratch home with one Claude session whose tab name and answer both hold escapes. */
function hostileHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herd-print-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const project = join(dir, '.claude/projects/-fixture');
  const sessions = join(dir, '.claude/sessions');
  const at = new Date().toISOString();
  const said = [{ type: 'text', text: `done ${ESCAPES}` }];
  const rows = [
    { type: 'user', timestamp: at, message: { role: 'user', content: 'hi' } },
    { type: 'assistant', timestamp: at, message: { role: 'assistant', content: said } },
  ];

  mkdirSync(project, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, '31.json'), JSON.stringify({ sessionId: id, cwd: '/fixture' }));
  writeFileSync(
    join(project, `${id}.jsonl`),
    rows.map((row) => `${JSON.stringify(row)}\n`).join('')
  );

  const terminal = { terminal: 't7', pane: 'p1', app: 'claude-code', status: 'idle' };
  const tab = { id: 'b1', name: TAB, terminals: [terminal] };
  const window = { spaces: [{ id: 's1', name: 'work', tabs: [tab] }] };
  const detail = {
    address: 't7',
    state: 'live',
    labels: {},
    foreground: { pid: 31, argv: ['claude'], cwd: '/fixture' },
  };
  const list = { terminals: [{ address: 't7', agent: 'claude-code' }] };
  const script = (name, body) =>
    writeFileSync(join(dir, name), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  const print = (value) => `console.log(${JSON.stringify(JSON.stringify(value))})`;

  script('hc', `if (process.argv[2] === 'ls') ${print(list)}; else ${print(detail)};`);
  script('herdr-app', `if (process.argv[2] === 'status') ${print({})}; else ${print(window)};`);

  for (const name of ['sqlite3', 'lsof', 'pgrep', 'ioreg']) {
    script(name, 'process.exit(1);');
  }

  const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, HERD_NO_VERIFY: '1' };

  return (...argv) =>
    spawnSync(process.execPath, [herd, ...argv], { env, encoding: 'utf8' }).stdout;
}

test('printable keeps newlines, tabs and emoji; oneLine folds a name', () => {
  assert.equal(
    printable('a\tb\nc\r\n\u{1f468}\u200d\u{1f4bb}'),
    'a\tb\nc\n\u{1f468}\u200d\u{1f4bb}'
  );
  assert.equal(printable('x\x1b[2J\x9b\x7f\u202ey'), 'x[2Jy');
  assert.equal(oneLine(' a\n\u2028 b '), 'a b');
});

test('no command prints an escape sequence, or a row forged by a tab name', (t) => {
  const run = hostileHome(t);

  for (const argv of [['last', 't7'], ['ls'], ['snapshot'], ['restore']]) {
    const out = run(...argv);

    assert.match(out, /t7|build|done/, argv.join(' '));
    assert.doesNotMatch(out, CONTROL, argv.join(' '));
    assert.equal(isForged(out), false, out);
  }
});

test('JSON output keeps a name exactly as it is', (t) => {
  const run = hostileHome(t);

  for (const argv of [['ls', '--json'], ['--json']]) {
    const out = run(...argv);

    assert.equal(JSON.parse(out)[0].tab, TAB, argv.join(' '));
    assert.doesNotMatch(out, CONTROL);
    assert.doesNotMatch(out, /\u202e/);
  }
});

test('tidy text gives a tab with a newline in its name one line', () => {
  const row = { address: 't7', space: 'work', tab: TAB, status: 'idle', at: null };
  const entry = { ...row, action: 'skip', why: `unreadable (one\n  ${FORGED})` };
  const report = {
    stopped: [],
    chains: [],
    legacy: [entry],
    read: [],
    notActed: [],
    exited: [{ ...row, app: 'claude-code', command: 'herd close t7' }],
    idle: [{ ...row, command: 'herd close t7' }],
    idleLeftOut: 0,
    staleDays: 3,
    steps: [],
  };

  assert.equal(lineOf(row, Date.now()).split('\n').length, 1);
  assert.equal(isForged(tidyLines(report).join('\n')), false);
});
