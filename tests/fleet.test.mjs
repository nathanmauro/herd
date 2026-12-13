import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ago,
  awayPlan,
  clipped,
  closePlan,
  dropViews,
  isAgent,
  lastWords,
  lineOf,
  ordered,
  rowsOf,
  summaryOf,
} from '../src/fleet.mjs';

const terminal = (address, status, app = 'claude-code') => ({
  terminal: address,
  pane: `p-${address}`,
  status,
  app,
});

const APP = {
  spaces: [
    {
      id: 'sp1',
      name: 'night-integrate',
      tabs: [
        { id: 'tb1', name: 'old→t72 JS: session 7', terminals: [terminal('t6t', 'idle')] },
        { id: 'tb2', name: 'JS: session 10', terminals: [terminal('t77', 'working')] },
      ],
    },
    {
      id: 'sp2',
      name: 'config',
      tabs: [
        {
          id: 'tb3',
          name: 'MC: split',
          settled: true,
          terminals: [terminal('t80', 'done'), terminal('t81', null, 'zsh')],
        },
        { id: 'tb4', name: 'MC: asks', terminals: [terminal('t78', 'blocked')] },
      ],
    },
  ],
};

const FEED = {
  sessions: [
    { address: 't6t', path: '/p/t6t.jsonl', program: 'claude', mtime: 1000 },
    { address: 't80', path: '/p/t80.jsonl', program: 'claude', mtime: 3000 },
  ],
};

const rows = rowsOf(APP, FEED);

test('rows join the window to transcripts and mark old and away tabs', () => {
  const old = rows.find((r) => r.address === 't6t');
  const split = rows.find((r) => r.address === 't80');

  assert.equal(rows.length, 5);
  assert.equal(old.superseded, true);
  assert.equal(old.alone, true);
  assert.equal(old.path, '/p/t6t.jsonl');
  assert.equal(split.settled, true);
  assert.equal(split.alone, false);
  assert.equal(rows.find((r) => r.address === 't77').path, null);
});

test('needs-you reads first, then working, done, idle, shells last', () => {
  assert.deepEqual(
    ordered(rows).map((r) => r.address),
    ['t78', 't77', 't80', 't6t', 't81']
  );
});

test('the summary counts statuses and old tabs for speaking', () => {
  assert.equal(summaryOf(rows), '5 sessions: 1 needs you, 1 working, 1 done, 1 idle; 1 old tab.');
});

test('a line carries address, where, status, age and marks', () => {
  const old = rows.find((r) => r.address === 't6t');

  assert.equal(
    lineOf(old, 1000 + 3 * 3600000),
    't6t  night-integrate / old→t72 JS: session 7  idle · 3h · old'
  );
});

test('ages read in minutes, hours, then days', () => {
  assert.equal(ago(0, 5), '');
  assert.equal(ago(1000, 1000), 'now');
  assert.equal(ago(0 + 1, 4 * 60000), '4m');
  assert.equal(ago(1, 47 * 3600000), '47h');
  assert.equal(ago(1, 72 * 3600000), '3d');
});

test('a whole tab closes as a tab; one terminal of a split closes as a pane', () => {
  const whole = closePlan(rows, ['t80', 't81']);
  const part = closePlan(rows, ['t80']);

  assert.deepEqual(
    whole.steps.map((s) => [s.command, s.args]),
    [['tab.close', { id: 'tb3', confirmed: true }]]
  );
  assert.deepEqual(
    part.steps.map((s) => [s.command, s.args]),
    [['pane.close', { pane: 'p-t80' }]]
  );
});

test('close refuses working, needs-you, itself, Bosun and unknowns', () => {
  const plan = closePlan(rows, ['t77', 't78', 't6t', 't80', 'tzz'], { self: 't6t', inUse: 't80' });
  const why = Object.fromEntries(plan.refused.map((r) => [r.address, r.why]));

  assert.equal(plan.steps.length, 0);
  assert.match(why.t77, /^working; confirm the target/);
  assert.match(why.t78, /^needs you; confirm the target/);
  assert.equal(why.t6t, "that's this session");
  assert.equal(why.t80, 'in use (protect hook); leave it open');
  assert.equal(why.tzz, 'not in the window');
});

test('--working lets a named working session close', () => {
  const plan = closePlan(rows, ['t77'], { working: true });

  assert.deepEqual(
    plan.steps.map((s) => s.addresses),
    [['t77']]
  );
});

test('away settles each tab once, working or not', () => {
  const plan = awayPlan(rows, ['t80', 't81', 't77']);

  assert.deepEqual(
    plan.steps.map((s) => [s.command, s.args.id]),
    [
      ['tab.settle', 'tb3'],
      ['tab.settle', 'tb2'],
    ]
  );
});

test('last words are the newest non-blank ask and answer', () => {
  const words = lastWords([
    { role: 'human', text: 'first' },
    { role: 'assistant', text: 'one' },
    { role: 'human', text: 'second' },
    { role: 'assistant', text: '  ' },
  ]);

  assert.deepEqual(words, { asked: 'second', said: 'one' });
});

test('clipping breaks on a word and flattens whitespace', () => {
  assert.equal(clipped('a  b\nc', 10), 'a b c');
  assert.equal(clipped('alpha beta gamma delta', 13), 'alpha beta…');
});

test('a view pane is not a session: only the terminal it shows is', () => {
  const app = {
    spaces: [
      {
        name: 'config',
        tabs: [
          { id: 'tb1', name: 'one', terminals: [terminal('t1', 'idle'), terminal('t2', 'idle')] },
        ],
      },
    ],
  };
  const hcLs = [
    { address: 't1', agent: 'claude' },
    { address: 't2', agent: 'hc' },
  ];

  assert.deepEqual(
    rowsOf(dropViews(app, hcLs), null).map((r) => r.address),
    ['t1']
  );
});

test('antigravity terminals count as first-class agent sessions alongside claude and codex', () => {
  assert.equal(isAgent({ app: 'antigravity', status: null }), true);
  assert.equal(isAgent({ app: 'zsh', status: null }), false);

  const app = {
    spaces: [
      {
        id: 'sp1',
        name: 'example-project',
        tabs: [
          { id: 'tb1', name: 'UI: voice', terminals: [terminal('t152', 'working', 'antigravity')] },
        ],
      },
    ],
  };
  const feed = {
    sessions: [
      { address: 't152', path: '/brain/cid/transcript.jsonl', program: 'antigravity', mtime: 5000 },
    ],
  };
  const [row] = rowsOf(app, feed);

  assert.equal(isAgent(row), true);
  assert.equal(row.app, 'antigravity');
  assert.equal(row.program, 'antigravity');
  assert.equal(row.path, '/brain/cid/transcript.jsonl');
});

test('Rex suggests a scoped close command and keeps tidy in preview mode', async () => {
  const { tidyLines, tidyPlan } = await import('../src/fleet.mjs');
  const now = 10 * 24 * 3600 * 1000;
  const rexRows = [
    {
      address: 'rex:0123abcd',
      pane: 'block:0123abcd-0000-4000-8000-000000000001',
      app: 'claude-code',
      status: 'idle',
      space: 'atlas',
      tab: 'old',
      tabId: 'window:1',
      alone: true,
      views: [],
      settled: false,
      superseded: false,
      holding: false,
      session: 's1',
      lineage: null,
      foreground: 'claude-code',
      path: '/p/s1.jsonl',
      program: 'claude',
      at: 1000,
      pinned: false,
    },
  ];
  const plan = tidyPlan(rexRows, { now, staleDays: 3, backend: 'rex' });

  assert.equal(plan.idle[0].command, 'herd --backend rex close rex:0123abcd');

  const synthetic = {
    ...plan,
    chains: [],
    legacy: [
      {
        address: 'rex:0123abcd',
        space: 'atlas',
        tab: 'old',
        status: 'idle',
        generation: null,
        state: null,
        action: 'close',
        why: null,
        outcome: null,
      },
    ],
    steps: [{ addresses: ['rex:0123abcd'] }],
  };
  const text = tidyLines(synthetic, { now, backend: 'rex' }).join('\n');

  assert.match(text, /Rex supports preview only/);
  assert.doesNotMatch(text, /--apply/);
});
