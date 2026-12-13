import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deepLines,
  deepOf,
  deepSummary,
  lastActivity,
  resultLine,
  scriptMeta,
} from '../src/deep.mjs';

const SCRIPT = `export const meta = {
  name: 'chapter2-build',
  description: 'Build chapter 2',
  phases: [
    { title: 'Backend', detail: 'run API' },
    { title: 'Web' },
    { title: 'Review' },
  ],
}

const X = { title: 'not a phase' }
`;

// Claude ends every transcript row with a newline; readTail drops a partial last line.
const assistant = (content) => `${JSON.stringify({ type: 'assistant', message: { content } })}\n`;

// A session folder as Claude leaves it mid-run: backend done, web running, a finished earlier run.
function session(t) {
  const root = mkdtempSync(join(tmpdir(), 'herd-deep-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dir = join(root, 'abc');
  const run = join(dir, 'subagents', 'workflows', 'wf_live-1');
  const old = join(dir, 'subagents', 'workflows', 'wf_old-2');
  const scripts = join(dir, 'workflows', 'scripts');

  mkdirSync(run, { recursive: true });
  mkdirSync(old, { recursive: true });
  mkdirSync(scripts, { recursive: true });

  writeFileSync(join(scripts, 'chapter2-build-wf_live-1.js'), SCRIPT);
  writeFileSync(
    join(run, 'journal.jsonl'),
    [
      { type: 'launched' },
      { type: 'started', agentId: 'b1', label: 'backend', phase: 'Backend' },
      { type: 'result', agentId: 'b1', result: 'Backend built.\nDetails below.' },
      { type: 'started', agentId: 'w1', label: 'web', phase: 'Web' },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n')
  );
  writeFileSync(join(run, 'agent-b1.jsonl'), assistant([{ type: 'text', text: 'done' }]));
  writeFileSync(
    join(run, 'agent-w1.jsonl'),
    assistant([{ type: 'tool_use', name: 'Bash', input: { description: 'Run selftest' } }])
  );

  writeFileSync(
    join(dir, 'workflows', 'wf_old-2.json'),
    JSON.stringify({
      workflowName: 'scout',
      status: 'completed',
      durationMs: 120000,
      agentCount: 3,
      timestamp: '2026-11-12T10:00:00Z',
      phases: [{ title: 'Scout' }],
    })
  );

  return `${dir}.jsonl`;
}

test('scriptMeta reads name, description and only the meta phases', () => {
  assert.deepEqual(scriptMeta(SCRIPT), {
    name: 'chapter2-build',
    description: 'Build chapter 2',
    phases: ['Backend', 'Web', 'Review'],
  });
});

test('lastActivity takes the newest assistant tool call or text', () => {
  const rows = [
    JSON.parse(assistant([{ type: 'text', text: 'Looking around' }]).trim()),
    { type: 'user', message: { content: 'tool output' } },
    JSON.parse(
      assistant([{ type: 'tool_use', name: 'Read', input: { file_path: '/a.js' } }]).trim()
    ),
  ];

  assert.equal(lastActivity(rows), 'Read: /a.js');
});

test('resultLine reads structured verdicts as their summary or fields', () => {
  assert.equal(resultLine('{"status":"done","summary":"Built it.\\nMore"}'), 'Built it.');
  assert.equal(resultLine('{"pass":false,"must_fix":["a","b"]}'), 'pass false, must_fix 2');
  assert.equal(resultLine('Plain words\nsecond'), 'Plain words');
});

test('deep view shows the live run by phase, newest agent first, and the finished one briefly', (t) => {
  const view = deepOf(session(t));
  const now = Date.now();
  const text = deepLines(view, now).join('\n');

  assert.match(
    text,
    /^running: chapter2-build · phase 2 of 3, Web · 1 running, 1 done · started just now/
  );
  assert.match(text, /phases: Backend \(done\), Web \(running\), Review/);
  assert.match(text, /web · Web · running · now · doing: Bash: Run selftest/);
  assert.match(text, /backend · Backend · done · now · said: Backend built\./);
  assert.match(text, /scout · completed .* · 3 agents, took 2m/);
  assert.deepEqual(deepSummary(view, now), [
    'workflow: chapter2-build · phase 2 of 3, Web · 1 running, 1 done',
  ]);
});
