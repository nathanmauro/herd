import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropViews, lineOf, rowsOf, summaryOf, withForeground } from '../src/fleet.mjs';
import { hookOf, lineageMap, protectedLookup } from '../src/hooks.mjs';
import {
  advanceCursor,
  closedSince,
  herdrMark,
  newestTurnOf,
  openBook,
  readStateOf,
  recordClosed,
  recordSettled,
} from '../src/cursor.mjs';
import {
  autoLogLines,
  heldWorkOf,
  isClaudeGitWatcher,
  busyWorkOf,
  isSessionPlumbing,
  lastPromptOf,
  pendingOf,
  tidyReport,
} from '../src/tidy.mjs';

const DAY = 24 * 3600 * 1000;
const NOW = 100 * DAY;

// hc sees the agent itself in front unless a test says otherwise.
const terminal = (address, status, app = 'claude-code', foreground = app) => ({
  terminal: address,
  pane: `p-${address}`,
  status,
  app,
  foreground,
});

const tab = (id, name, ...terminals) => ({ id, name, terminals });

// Rotations keep the tab name, so chains share one; only the map tells them apart.
const APP = {
  spaces: [
    {
      id: 'sp1',
      name: 'example-project',
      tabs: [
        tab('tb1', 'UI: box', terminal('t1', 'done')),
        tab('tb2', 'UI: box', terminal('t2', 'idle')),
        tab('tb3', 'UI: box', terminal('t3', 'working')),
        tab('tb4', 'UI: voice', terminal('t4', 'working')),
        tab('tb5', 'UI: voice', terminal('t5', 'idle')),
      ],
    },
    {
      id: 'sp2',
      name: 'atlas',
      tabs: [
        tab('tb6', 'CKPT: guard', terminal('t6', 'idle')),
        tab('tb7', 'CKPT: guard', terminal('t7', 'done')),
        tab('tb8', 'CKPT: hold', terminal('t8', 'done')),
        tab('tb9', 'CKPT: hold', terminal('t9', 'idle')),
        tab('tb10', 'CKPT: reused', terminal('t10', 'idle')),
        tab('tb11', 'old→t3 UI: box early', terminal('t11', 'idle')),
        tab('tb12', 'DEMO: stale', terminal('t12', 'idle')),
        tab('tb13', 'DEMO: no transcript', terminal('t13', 'idle')),
        tab('tb14', 'DEMO: yesterday', terminal('t14', 'done')),
      ],
    },
  ],
};

const session = (address, id, mtime = NOW - DAY / 2) => ({
  address,
  id,
  path: `/p/${id}.jsonl`,
  program: 'claude',
  mtime,
});

const FEED = {
  sessions: [
    session('t1', 's1'),
    session('t2', 's2'),
    session('t3', 's3'),
    session('t4', 's4'),
    session('t5', 's5'),
    session('t6', 's6'),
    session('t7', 's7'),
    session('t8', 's8'),
    session('t9', 's9'),
    session('t10', 's10-now'),
    session('t11', 's11'),
    session('t12', 's12', NOW - 5 * DAY),
    session('t14', 's14', NOW - DAY),
  ],
};

const record = (session, lineage, generation, state = 'frozen') => ({
  session,
  lineage,
  generation,
  generations: 3,
  state,
});

const MAP = {
  t1: record('s1', 'L-box', 1),
  t2: record('s2', 'L-box', 2),
  t3: record('s3', 'L-box', 3, 'tip'),
  t4: record('s4', 'L-voice', 1),
  t5: record('s5', 'L-voice', 2, 'tip'),
  t6: record('s6', 'L-guard', 1),
  t7: record('s7', 'L-guard', 2, 'tip'),
  t8: record('s8', 'L-hold', 1, 'holding'),
  t9: record('s9', 'L-hold', 2, 'tip'),
  // t10 once held an older session of a lineage that moved on; it runs another one now.
  t10: record('s10-then', 'L-reused', 1),
  t99: record('s99', 'L-reused', 2, 'tip'),
};

// A terminal hc can read, unpinned, with a foreground process.
const DETAIL = { labels: {}, foreground: { pid: 1 } };

function fake(options = {}) {
  const { app = APP, feed = FEED, lineage = MAP } = options;
  // The operator's own terminal: known, and not one of the tabs in APP.
  const { held = {}, failing = [], self = 't-op' } = options;
  const { inUse = { ok: true, ids: [] }, focus = { ok: true, tab: null } } = options;
  const { prompts = {}, details = {} } = options;
  // Read state and running work of finished current sessions; unread unless a test says so.
  const { readStates = {}, busy = {}, asking = [], closedRecently = 0 } = options;
  // The settle ledger tidy reads (newest per tab id), or an Error when it can't be read.
  const { settledBefore = [] } = options;
  const closedLog = [];
  const settledLog = [];
  // What the re-check before each step reads instead, once planning is done.
  const { later = {} } = options;
  const calls = [];
  let reads = 0;
  const now = () => reads > 1;

  const io = {
    window: () => {
      reads += 1;

      if (now() && later.window instanceof Error) {
        throw later.window;
      }

      return now() ? (later.app ?? app) : app;
    },
    sessions: () => feed,
    lineage: () => lineage,
    rows: (window, sessions, map) => rowsOf(window, sessions, map),
    detail: (address) => {
      const detail = details[address] ?? DETAIL;

      if (detail instanceof Error) {
        throw detail;
      }

      return detail;
    },
    heldWork: (row) => held[row.address] ?? null,
    busyWork: (row) => busy[row.address] ?? null,
    book: () => ({ path: null, cursors: new Map(), unseen: new Set() }),
    readState: (row) => {
      const states = now() ? (later.readStates ?? readStates) : readStates;

      return states[row.address] ?? { read: false, since: null, why: 'unread' };
    },
    closed: (entry) => closedLog.push(entry),
    closedSince: () => closedRecently,
    settled: (entry) => settledLog.push(entry),
    settledBook: () => {
      if (settledBefore instanceof Error) {
        throw settledBefore;
      }

      return new Map(settledBefore.map((entry) => [entry.tabId, entry]));
    },
    asks: (row) => asking.includes(row.address),
    lastPrompt: (row) => {
      const read = now() ? (later.prompts ?? prompts) : prompts;

      return read[row.address] ?? { at: NOW - 2 * 60 * 60000, known: true, from: null };
    },
    focus: () => (now() ? (later.focus ?? focus) : focus),
    act: (command, args) => {
      calls.push([command, args]);

      if (failing.includes(args.id)) {
        throw new Error(`${command}: no such tab`);
      }
    },
    self: () => self,
    inUse: () => inUse,
    now: () => NOW,
  };

  return { io, calls, closedLog, settledLog };
}

const tidyJson = (argv, io) => JSON.parse(tidyReport([...argv, '--json'], io).text);

const verdicts = (report) => {
  const entries = [...report.chains.flatMap((c) => c.predecessors), ...report.legacy];

  return Object.fromEntries(entries.map((e) => [e.address, e.why ? `skip` : e.action]));
};

test('plan mode makes no mutating call', () => {
  const { io, calls } = fake();
  const { text, failed } = tidyReport([], io);

  assert.deepEqual(calls, []);
  assert.equal(failed, false);
  assert.match(text, /^tidy plan: 5 to close, 1 skipped/m);
});

test('a three-generation chain keeps the newest and closes the two older', () => {
  const report = tidyJson([], fake().io);
  const box = report.chains.find((c) => c.lineage === 'L-box');

  assert.deepEqual(box.keep, {
    address: 't3',
    generation: 3,
    space: 'example-project',
    tab: 'UI: box',
    status: 'working',
  });
  assert.equal(box.recorded, 3);
  assert.deepEqual(
    box.predecessors.map((e) => [e.address, e.generation, e.action]),
    [
      ['t2', 2, 'close'],
      ['t1', 1, 'close'],
    ]
  );
});

test('the newest of a lineage is never old, even under a legacy name', () => {
  const app = { spaces: [{ name: 'x', tabs: [tab('tb1', 'old→t0 X', terminal('t3', 'idle'))] }] };
  const [row] = rowsOf(app, FEED, MAP);

  assert.equal(row.superseded, false);
});

test('a working predecessor is skipped', () => {
  const report = tidyJson([], fake().io);
  const [voice] = report.chains.find((c) => c.lineage === 'L-voice').predecessors;

  assert.equal(voice.action, 'skip');
  assert.match(voice.why, /^working; confirm the target/);
});

test('the own tab is skipped', () => {
  const report = tidyJson([], fake({ self: 't6' }).io);
  const [own] = report.chains.find((c) => c.lineage === 'L-guard').predecessors;

  assert.equal(own.action, 'skip');
  assert.equal(own.why, "that's this session");
});

test('a stale holding marker does not block, live held work does', () => {
  const stale = tidyJson([], fake().io);
  const live = tidyJson([], fake({ held: { t8: 'processes: bash' } }).io);
  const holder = (report) => report.chains.find((c) => c.lineage === 'L-hold').predecessors[0];

  assert.equal(holder(stale).state, 'holding');
  assert.equal(holder(stale).action, 'close');
  assert.equal(holder(live).action, 'skip');
  assert.match(holder(live).why, /^still holding live work \(processes: bash\)/);
});

test('only holders are checked for held work', () => {
  const checked = [];
  const { io } = fake();

  tidyReport([], { ...io, heldWork: (row) => checked.push(row.address) && null });

  assert.deepEqual(checked, ['t8']);
});

test('a terminal whose live session does not match the record is not marked', () => {
  const rows = rowsOf(APP, FEED, MAP);
  const reused = rows.find((r) => r.address === 't10');

  assert.equal(reused.superseded, false);
  assert.equal(reused.lineage, null);
  assert.equal(verdicts(tidyJson([], fake().io)).t10, undefined);
});

test('a legacy old→ tab with no record is picked up', () => {
  const report = tidyJson([], fake().io);

  assert.deepEqual(
    report.legacy.map((e) => [e.address, e.action]),
    [['t11', 'close']]
  );
});

test('--away settles and never closes', () => {
  const { io, calls } = fake();
  const { text, failed } = tidyReport(['--apply', '--away'], io);

  assert.equal(failed, false);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(([command]) => command === 'tab.settle'));
  assert.match(text, /t1 {2}example-project \/ UI: box {2}gen 1 · done · frozen {2}-> {2}put away/);
});

// The app with one terminal's status swapped, or without some tabs.
const withStatus = (address, status) => ({
  spaces: APP.spaces.map((space) => ({
    ...space,
    tabs: space.tabs.map((t) => ({
      ...t,
      terminals: t.terminals.map((x) => (x.terminal === address ? { ...x, status } : x)),
    })),
  })),
});

const withoutTabs = (...ids) => ({
  spaces: APP.spaces.map((space) => ({
    ...space,
    tabs: space.tabs.filter((t) => !ids.includes(t.id)),
  })),
});

test('--away leaves working and needs-you predecessors in sight', () => {
  const { io, calls } = fake({ app: withStatus('t2', 'blocked') });
  const report = tidyJson(['--apply', '--away'], io);
  const settled = calls.map(([, args]) => args.id);
  const box = report.chains.find((c) => c.lineage === 'L-box');
  const voice = report.chains.find((c) => c.lineage === 'L-voice');

  assert.deepEqual(settled, ['tb1', 'tb6', 'tb8', 'tb11']);
  assert.match(box.predecessors[0].why, /^needs you; confirm the target/);
  assert.match(voice.predecessors[0].why, /^working; confirm the target/);
});

test('when the newest generation is gone, the newest open one is kept', () => {
  const report = tidyJson([], fake({ app: withoutTabs('tb3') }).io);
  const box = report.chains.find((c) => c.lineage === 'L-box');
  const rows = rowsOf(withoutTabs('tb3'), FEED, MAP);

  assert.equal(box.keep.address, 't2');
  assert.equal(box.keep.generation, 2);
  assert.equal(box.recorded, 3);
  assert.deepEqual(
    box.predecessors.map((e) => [e.address, e.action]),
    [['t1', 'close']]
  );
  assert.equal(rows.find((r) => r.address === 't2').superseded, false);
});

test('a newest generation whose terminal now runs another session does not count', () => {
  const feed = {
    sessions: FEED.sessions.map((s) => (s.address === 't3' ? session('t3', 'x') : s)),
  };
  const { io } = fake({ feed });
  const box = tidyJson([], io).chains.find((c) => c.lineage === 'L-box');
  const lines = tidyReport([], io).text.split('\n');

  assert.equal(box.keep.address, 't2');
  assert.ok(lines.includes('chain L-box · newest gen 2 open (gen 3 not in the window)'));
});

test('a chain with only its newest open is left alone', () => {
  const report = tidyJson([], fake({ app: withoutTabs('tb1', 'tb2') }).io);

  assert.equal(
    report.chains.find((c) => c.lineage === 'L-box'),
    undefined
  );
});

test('an unreadable map falls back to the legacy prefix', () => {
  const rows = rowsOf(APP, FEED, null);
  const report = tidyJson([], fake({ lineage: null }).io);

  assert.deepEqual(
    rows.filter((r) => r.superseded).map((r) => r.address),
    ['t11']
  );
  assert.equal(report.lineageRead, false);
  assert.deepEqual(report.chains, []);
  assert.deepEqual(
    report.legacy.map((e) => e.address),
    ['t11']
  );
});

test('a failing close is reported and the rest still run', () => {
  const { io, calls } = fake({ failing: ['tb2'] });
  const { text, failed } = tidyReport(['--apply'], io);

  assert.equal(failed, true);
  assert.deepEqual(
    calls.map(([, args]) => args.id),
    ['tb1', 'tb2', 'tb6', 'tb8', 'tb11']
  );
  assert.match(text, /t2 .* {2}-> {2}failed: tab\.close: no such tab/);
  assert.match(text, /t1 .* {2}-> {2}closed/);
  assert.match(text, /^tidy: closed 4, failed 1, skipped 1/m);
});

test('idle sessions are listed, never acted on, and ageless ones are counted out', () => {
  const { io, calls } = fake();
  const report = tidyJson(['--apply', '--stale-days', '2'], io);
  const closed = calls.map(([, args]) => args.id);

  assert.deepEqual(report.idle, [
    {
      address: 't12',
      space: 'atlas',
      tab: 'DEMO: stale',
      status: 'idle',
      at: NOW - 5 * DAY,
      age: '5d',
      command: 'herd close t12',
    },
  ]);
  assert.equal(report.idleLeftOut, 1);
  assert.ok(!closed.includes('tb12'));
});

test('the human plan reads chain by chain, then legacy, idle and one summary line', () => {
  const lines = tidyReport(['--stale-days', '2'], fake().io).text.split('\n');

  assert.deepEqual(lines.slice(0, 4), [
    'chain L-box · newest gen 3',
    '  t3  example-project / UI: box  gen 3 · working  ->  keep',
    '  t2  example-project / UI: box  gen 2 · idle · frozen  ->  close',
    '  t1  example-project / UI: box  gen 1 · done · frozen  ->  close',
  ]);
  const legacyHead = 'old→ / hold→ tabs, old by name only (no confirmed lineage record)';

  assert.ok(lines.includes(legacyHead));
  assert.ok(lines.includes('idle, your call (no activity in 2+ days)'));
  assert.ok(lines.includes('  t12  atlas / DEMO: stale  idle · 5d  ->  herd close t12'));
  assert.ok(lines.includes('  1 left out: no activity age on record'));
  assert.match(lines.at(-1), /^tidy plan: 5 to close, 1 skipped \(4 chains, 1 legacy\)/);
});

test('ls marks and counts by lineage', () => {
  const rows = rowsOf(APP, FEED, MAP);
  const old = rows.filter((r) => r.superseded).map((r) => r.address);

  assert.deepEqual(old, ['t1', 't2', 't4', 't6', 't8', 't11']);
  assert.match(summaryOf(rows), /; 6 old tabs\.$/);
  assert.match(lineOf(rows[0], NOW), / · old$/);
});

test('a bad --stale-days is a usage error', () => {
  const { text, failed } = tidyReport(['--stale-days', 'x'], fake().io);

  assert.equal(failed, true);
  assert.match(text, /^usage: herd tidy/);
});

test('the lineage map loads from the lineage hook and is null when it fails', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herd-guard-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const good = join(dir, 'good');
  const bad = join(dir, 'bad');

  writeFileSync(good, `#!/bin/sh\necho '${JSON.stringify({ t1: MAP.t1 })}'\n`);
  writeFileSync(bad, '#!/bin/sh\necho broken >&2\nexit 2\n');
  chmodSync(good, 0o755);
  chmodSync(bad, 0o755);

  assert.deepEqual(lineageMap({ argv: [good] }), { t1: MAP.t1 });
  assert.equal(lineageMap({ argv: [bad] }), null);
  assert.equal(lineageMap({ error: 'the lineage hook is missing' }), null);
  assert.equal(lineageMap(null), null);
});

const entryOf = (report, address) => {
  const entries = [...report.chains.flatMap((c) => c.predecessors), ...report.legacy];

  return entries.find((e) => e.address === address);
};

test('a candidate with no status or one herd does not know is skipped', () => {
  const none = tidyJson([], fake({ app: withStatus('t2', null) }).io);
  const odd = tidyJson([], fake({ app: withStatus('t2', 'thinking') }).io);

  assert.equal(entryOf(none, 't2').action, 'skip');
  assert.match(entryOf(none, 't2').why, /^status unknown; can't tell what it's doing/);
  assert.match(entryOf(odd, 't2').why, /^status thinking; can't tell/);
});

test('a session the protect hook names is skipped, by terminal, pane or session id', () => {
  const byTerminal = tidyJson([], fake({ inUse: { ok: true, ids: ['t2'] } }).io);
  const byPane = tidyJson([], fake({ inUse: { ok: true, ids: ['p-t6'] } }).io);
  const bySession = tidyJson([], fake({ inUse: { ok: true, ids: ['p-x', 's1'] } }).io);

  assert.equal(entryOf(byTerminal, 't2').why, 'in use (protect hook); leave it open');
  assert.equal(entryOf(byPane, 't6').why, 'in use (protect hook); leave it open');
  assert.equal(entryOf(bySession, 't1').why, 'in use (protect hook); leave it open');
  assert.equal(entryOf(bySession, 't2').action, 'close');
});

test('a failed protect hook stops every action and says so', () => {
  const { io, calls } = fake({ inUse: { ok: false, why: 'timed out' } });
  const { text, failed } = tidyReport(['--apply'], io);
  const report = tidyJson([], fake({ inUse: { ok: false, why: 'timed out' } }).io);
  const entries = [...report.chains.flatMap((c) => c.predecessors), ...report.legacy];

  assert.deepEqual(calls, []);
  assert.equal(failed, true);
  assert.match(text, /^stopped: can't tell which sessions are in use \(timed out\); nothing is/);
  assert.ok(entries.every((e) => e.action === 'skip'));
  assert.equal(report.counts.planned, 0);
});

test('the tab on screen is skipped, and an unreadable focus stops everything', () => {
  const shown = tidyJson([], fake({ focus: { ok: true, tab: 'tb2' } }).io);
  const { io, calls } = fake({ focus: { ok: false, why: 'no window' } });
  const { text } = tidyReport(['--apply'], io);

  assert.equal(entryOf(shown, 't2').why, 'on screen in Herdr.app now');
  assert.equal(entryOf(shown, 't1').action, 'close');
  assert.deepEqual(calls, []);
  assert.match(text, /^stopped: can't tell which tab is on screen \(no window\)/);
});

test('a prompt in the last 15 minutes, or one that cannot be ruled out, skips', () => {
  const prompts = {
    t1: { at: NOW - 4 * 60000, known: true },
    t2: { at: null, known: false, why: 'no transcript' },
    t6: { at: NOW - 20 * 60000, known: true },
  };
  const report = tidyJson([], fake({ prompts }).io);

  assert.equal(entryOf(report, 't1').why, 'user prompted it 4m ago');
  assert.match(entryOf(report, 't2').why, /^can't tell whether the user used it lately \(no/);
  assert.equal(entryOf(report, 't6').action, 'close');
});

test('a pinned candidate is skipped, a pinned idle one is not listed, an unknown pin skips', () => {
  const pinned = { labels: { 'herdr.pinned': '1' }, foreground: { pid: 1 } };
  const details = { t2: pinned, t12: pinned, t1: new Error('hc: no such terminal') };
  const report = tidyJson(['--stale-days', '2'], fake({ details }).io);

  assert.equal(entryOf(report, 't2').why, 'pinned in Herdr.app');
  assert.equal(entryOf(report, 't1').why, "can't read whether it's pinned");
  assert.deepEqual(report.idle, []);
});

// One more space: a Codex tab whose agent quit, an old one that did too, and a split tab.
const withExtras = (...tabs) => ({
  spaces: [...APP.spaces, { id: 'sp3', name: 'extra', tabs }],
});

test('agents that quit to a shell are listed for review and never acted on', () => {
  const app = withExtras(
    tab('tb20', 'ID: products (codex)', terminal('t20', null, 'codex', 'zsh')),
    tab('tb21', 'old→t3 UI: box older', terminal('t21', 'idle', 'claude-code', 'zsh')),
    tab('tb22', 'ID: pinned (codex)', terminal('t22', null, 'codex', 'zsh'))
  );
  const details = { t22: { labels: { 'herdr.pinned': 'true' }, foreground: { pid: 1 } } };
  const { io, calls } = fake({ app, details });
  const report = tidyJson(['--apply'], io);
  const lines = tidyReport([], fake({ app, details }).io).text.split('\n');

  assert.deepEqual(
    report.exited.map((x) => [x.address, x.command]),
    [
      ['t20', 'herd close t20'],
      ['t21', 'herd close t21'],
    ]
  );
  assert.equal(entryOf(report, 't21'), undefined);
  assert.equal(report.idleLeftOut, 1);
  assert.ok(!calls.some(([, args]) => ['tb20', 'tb21', 'tb22'].includes(args.id)));
  assert.ok(lines.includes('agent exited, your call (the agent quit; its tab is a bare shell)'));
  assert.ok(lines.includes('  t20  extra / ID: products (codex)  codex  ->  herd close t20'));
  assert.match(lines.at(-1), /; 1 idle and 2 exited for your call, 1 left out\./);
});

test('in a tab with two terminals only the candidate closes; the other pane survives', () => {
  const app = withExtras(
    tab('tb23', 'old→t3 split', terminal('t23', 'idle'), terminal('t24', 'idle', null))
  );
  const { io, calls } = fake({ app });

  tidyReport(['--apply'], io);

  assert.ok(calls.some(([command, args]) => command === 'pane.close' && args.pane === 'p-t23'));
  assert.ok(!calls.some(([, args]) => args.id === 'tb23' || args.pane === 'p-t24'));
});

test('--away never hides a pane that is not going', () => {
  const app = withExtras(
    tab('tb23', 'old→t3 split', terminal('t23', 'idle'), terminal('t24', 'idle', null))
  );
  const { io, calls } = fake({ app });
  const report = tidyJson(['--apply', '--away'], io);

  assert.equal(entryOf(report, 't23').why, 'shares its tab with t24, which stays');
  assert.ok(!calls.some(([, args]) => args.id === 'tb23'));
});

test('--away does not re-plan tabs already put away', () => {
  const app = {
    spaces: APP.spaces.map((space) => ({
      ...space,
      tabs: space.tabs.map((t) => (t.id === 'tb1' ? { ...t, settled: true } : t)),
    })),
  };
  const { io, calls } = fake({ app });
  const report = tidyJson(['--apply', '--away'], io);
  const lines = tidyReport(['--away'], fake({ app }).io).text.split('\n');

  assert.equal(entryOf(report, 't1').action, 'already away');
  assert.equal(report.counts.alreadyAway, 1);
  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
  assert.ok(
    lines.includes('  t1  example-project / UI: box  gen 1 · done · frozen  ->  already put away')
  );
  assert.match(lines.at(-1), /^tidy plan: 4 to put away, 1 skipped, 1 already away/);
});

test('--json entries carry no step index', () => {
  const report = tidyJson(['--apply'], fake().io);
  const entries = [...report.chains.flatMap((c) => c.predecessors), ...report.legacy];

  assert.ok(entries.every((e) => !('step' in e)));
  assert.equal('steps' in report, false);
});

test('hc ls marks what is in front of each terminal', () => {
  const app = { spaces: [{ name: 'x', tabs: [tab('tb1', 'a', terminal('t1', null, 'codex'))] }] };
  const [row] = rowsOf(withForeground(app, [{ address: 't1', agent: 'zsh' }]), null);

  assert.equal(row.foreground, 'zsh');
});

// Real files for the readers: a scratch folder, executable fakes, a transcript.
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herd-tidy-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let made = 0;

  // Numbered, so two fakes given the same name don't overwrite each other.
  const script = (name, body) => {
    made += 1;

    const path = join(dir, `${name}-${made}`);

    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);

    return path;
  };

  const file = (name, text) => {
    const path = join(dir, name);

    writeFileSync(path, text);

    return path;
  };

  return { dir, script, file };
}

const jsonl = (...records) => `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;

// A holder's lineage hook status: what it holds and what still runs.
function guardWith(box, { items, inFlight = [], transcript }) {
  const session = {
    session_id: 's8',
    sensor: transcript ? { transcript_path: transcript } : null,
    holding: items ? { successor: 't9', items } : null,
    in_flight: inFlight,
  };

  return box.script('guard', `cat <<'JSON'\n${JSON.stringify({ session })}\nJSON`);
}

const BASH_ITEM = { kind: 'bash', id: 'b1', run_id: null, name: 'lab server' };

test('held work: a stale marker whose items ended and no children is nothing', (t) => {
  const box = scratch(t);
  const transcript = box.file(
    's8.jsonl',
    jsonl({ type: 'user', timestamp: '2026-01-01T00:00:00Z' })
  );
  const guard = guardWith(box, { items: [BASH_ITEM], transcript });
  const tools = {
    lineage: () => ({ argv: [guard] }),
    pgrep: box.script('pgrep', 'exit 1'),
    projects: box.dir,
  };
  const row = { address: 't8', session: 's8', path: transcript, program: 'claude' };

  assert.equal(heldWorkOf(row, { foreground: { pid: 42 } }, tools), null);

  // Through tidy too: the holder closes.
  const { io } = fake();
  const heldWork = (r, detail) => heldWorkOf({ ...r, path: transcript }, detail, tools);
  const report = tidyJson([], { ...io, heldWork });

  assert.equal(entryOf(report, 't8').action, 'close');
});

test('held work: an item still in flight, children, or anything unreadable holds', (t) => {
  const box = scratch(t);
  const transcript = box.file(
    's8.jsonl',
    jsonl({ type: 'user', timestamp: '2026-01-01T00:00:00Z' })
  );
  const row = { address: 't8', session: 's8', path: transcript, program: 'claude' };
  const detail = { foreground: { pid: 42 } };
  const none = box.script('pgrep-none', 'exit 1');
  const tools = (guard, pgrep = none, projects = box.dir) => ({
    lineage: () => ({ argv: [guard] }),
    pgrep,
    projects,
  });

  const running = guardWith(box, { items: [BASH_ITEM], inFlight: [BASH_ITEM], transcript });
  const unread = box.script('pgrep-bad', 'echo "pgrep: bad" >&2\nexit 3');
  const kids = box.script('pgrep-kids', 'echo "4242 node"');
  const ended = guardWith(box, { items: [BASH_ITEM], transcript });
  const noRecord = guardWith(box, { items: null, transcript });
  const unseen = guardWith(box, { items: [BASH_ITEM] });
  const broken = box.script('guard-bad', 'echo nope >&2\nexit 2');

  assert.equal(heldWorkOf(row, detail, tools(running)), 'held: bash lab server');
  assert.equal(heldWorkOf(row, detail, tools(ended, unread)), "can't read its processes");
  assert.equal(heldWorkOf(row, {}, tools(ended)), "can't read its processes");
  assert.equal(heldWorkOf(row, detail, tools(ended, kids)), 'processes: node');
  assert.equal(heldWorkOf(row, detail, tools(noRecord)), 'no holding record lists what it holds');
  assert.match(heldWorkOf(row, detail, tools(unseen)), /can't find its transcript/);
  assert.match(heldWorkOf(row, detail, tools(broken)), /^lineage hook status unreadable \(nope\)/);
});

test('held work: a transcript the lineage hook finds under projects counts as seen', (t) => {
  const box = scratch(t);
  const project = join(box.dir, 'proj');

  mkdirSync(project);
  writeFileSync(join(project, 's8.jsonl'), '');

  const guard = guardWith(box, { items: [BASH_ITEM] });
  const tools = {
    lineage: () => ({ argv: [guard] }),
    pgrep: box.script('pgrep', 'exit 1'),
    projects: box.dir,
  };
  const row = { address: 't8', session: 's8', path: null, program: 'claude' };

  assert.equal(heldWorkOf(row, { foreground: { pid: 42 } }, tools), null);
});

test('the last prompt is read from the transcript and fails closed', (t) => {
  const box = scratch(t);
  const at = (minutes) => new Date(NOW - minutes * 60000).toISOString();
  const human = (minutes, text = 'go on') => ({
    type: 'user',
    timestamp: at(minutes),
    message: { role: 'user', content: text },
  });
  const notice = (minutes) => human(minutes, '<task-notification>done</task-notification>');
  const said = (minutes) => ({ type: 'assistant', timestamp: at(minutes), message: {} });

  const recent = box.file('recent.jsonl', jsonl(human(60), human(4), said(1)));
  const quiet = box.file('quiet.jsonl', jsonl(human(60), notice(2), said(1)));
  const never = box.file('never.jsonl', jsonl(said(2)));

  const found = (minutes) => ({ at: NOW - minutes * 60000, known: true, from: null });

  assert.deepEqual(lastPromptOf(recent, NOW - 15 * 60000), found(4));
  assert.deepEqual(lastPromptOf(quiet, NOW - 15 * 60000), found(60));
  assert.deepEqual(lastPromptOf(never, NOW - 15 * 60000), { at: null, known: true });
  assert.equal(lastPromptOf(null, NOW).known, false);
  assert.equal(lastPromptOf(join(box.dir, 'missing.jsonl'), NOW).known, false);
});

test('the protect hook fails closed on errors and anything but on or off', (t) => {
  const box = scratch(t);
  const panel = (state) => box.script(`protect-${state.phase}`, `echo '${JSON.stringify(state)}'`);

  const on = panel({ phase: 'on', session: { pane_id: 't5', session_id: 's5' } });
  const off = panel({ phase: 'off', session: null });
  const starting = panel({ phase: 'starting', session: null });
  const nameless = panel({ phase: 'on', session: null });
  const failing = box.script('protect-fail', 'echo boom >&2\nexit 1');
  const garbage = box.script('protect-garbage', 'echo not json');

  const hook = (path) => ({ argv: [path] });

  assert.deepEqual(protectedLookup(hook(on)), {
    ok: true,
    ids: ['t5', 's5'],
    paneBackend: 'herdr',
  });
  assert.deepEqual(protectedLookup(hook(off)), { ok: true, ids: [], paneBackend: null });
  assert.deepEqual(protectedLookup(null), { ok: true, ids: [], paneBackend: null });
  assert.deepEqual(protectedLookup({ error: 'the protect hook /x is missing' }), {
    ok: false,
    why: 'the protect hook /x is missing',
  });
  assert.deepEqual(protectedLookup(hook(starting)), {
    ok: false,
    why: 'the protect hook reports starting',
  });
  assert.equal(protectedLookup(hook(nameless)).ok, false);
  assert.deepEqual(protectedLookup(hook(failing)), { ok: false, why: 'boom' });
  assert.equal(protectedLookup(hook(garbage)).ok, false);
});

test('hooks come from env first, then hooks.json, and fail closed when unusable', (t) => {
  const box = scratch(t);
  const program = box.script('lineage', 'exit 0');
  const file = join(box.dir, 'hooks.json');
  const write = (config) =>
    writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config));

  assert.equal(hookOf('lineage', { env: {}, file }), null);

  write({ lineage: [program, '--flag'], protect: null });
  assert.deepEqual(hookOf('lineage', { env: {}, file }), { argv: [program, '--flag'] });
  assert.equal(hookOf('protect', { env: {}, file }), null);
  assert.deepEqual(hookOf('lineage', { env: { HERD_LINEAGE_HOOK: program }, file }), {
    argv: [program],
  });

  write({ spawnGuard: 'relative-guard' });
  assert.match(hookOf('spawnGuard', { env: {}, file }).error, /absolute path/);

  write({ protect: join(box.dir, 'missing') });
  assert.match(hookOf('protect', { env: {}, file }).error, /is missing/);

  write('{ not json');
  assert.match(hookOf('lineage', { env: {}, file }).error, /unreadable/);
});

// B1: a record the map holds for a terminal that doesn't match its live session.
test('a legacy-named tab whose terminal has a non-matching record is skipped, not closed', () => {
  const app = withExtras(
    tab('tb30', 'old→t9 reused', terminal('t30', 'idle')),
    tab('tb31', 'old→t9 unknown', terminal('t31', 'idle'))
  );
  const feed = { sessions: [...FEED.sessions, session('t30', 's30')] };
  const lineage = { ...MAP, t30: record('s-old', 'L-x', 1), t31: record('s-old2', 'L-y', 1) };
  const { io, calls } = fake({ app, feed, lineage });
  const report = tidyJson(['--apply'], io);

  assert.equal(entryOf(report, 't30').action, 'skip');
  assert.match(entryOf(report, 't30').why, /names session s-old, not the live s30/);
  assert.match(entryOf(report, 't31').why, /live session can't be read/);
  assert.ok(!calls.some(([, args]) => ['tb30', 'tb31'].includes(args.id)));
});

test('--apply without the lineage map stops; plan mode warns', () => {
  const { io, calls } = fake({ lineage: null });
  const applied = tidyReport(['--apply'], io);
  const planned = tidyReport([], fake({ lineage: null }).io);

  assert.deepEqual(calls, []);
  assert.equal(applied.failed, true);
  assert.match(
    applied.text,
    /^stopped: no lineage map \(hook not configured or unreadable\), and old tabs/
  );
  assert.equal(planned.failed, false);
  assert.match(planned.text, /^warning: no lineage map \(hook not configured or unreadable\)/m);
});

// B2: only a confirmed agent in front makes a candidate.
test('a candidate whose foreground is not its agent, or unknown, is skipped', () => {
  const app = withExtras(
    tab('tb32', 'old→t9 nvim', terminal('t32', 'done', 'claude-code', 'nvim')),
    tab('tb33', 'old→t9 nothing', terminal('t33', 'done', 'claude-code', null)),
    tab('tb34', 'old→t9 shell', terminal('t34', 'done', 'claude-code', 'zsh'))
  );
  const { io, calls } = fake({ app });
  const report = tidyJson(['--apply'], io);

  assert.equal(entryOf(report, 't32').why, 'hc sees nvim in front, not claude-code');
  assert.equal(entryOf(report, 't33').why, 'hc sees nothing it can name in front, not claude-code');
  assert.equal(entryOf(report, 't34'), undefined);
  assert.ok(report.exited.some((x) => x.address === 't34'));
  assert.ok(!calls.some(([, args]) => ['tb32', 'tb33', 'tb34'].includes(args.id)));
});

// S1: the window is read again right before each step.
test('a step whose candidate changed since the plan is not carried out', () => {
  const recent = { t2: { at: NOW - 60000, known: true } };
  const cases = [
    [{ app: withStatus('t1', 'working') }, 'tb1', /t1 now working$/],
    [{ prompts: recent }, 'tb2', /t2 user prompted it 1m ago$/],
    [{ focus: { ok: true, tab: 'tb6' } }, 'tb6', /t6 on screen in Herdr.app now$/],
    [{ focus: { ok: false, why: 'gone' } }, 'tb1', /t1 can't tell which tab is on screen/],
    [{ app: withoutTabs('tb11') }, 'tb11', /t11 gone from the window$/],
    [{ window: new Error('herdr-app down') }, 'tb1', /can't read the window again/],
  ];

  for (const [later, id, why] of cases) {
    const { io, calls } = fake({ later });
    const { text, failed } = tidyReport(['--apply'], io);
    const address = id.replace('tb', 't');
    const line = text.split('\n').find((l) => l.startsWith(`  ${address}  `));

    assert.ok(!calls.some(([, args]) => args.id === id), id);
    assert.match(line, /->  not done, changed since the plan: /);
    assert.match(line, why);
    assert.equal(failed, true);
  }
});

test('a step whose tab gained a pane since the plan is not carried out', () => {
  const split = tab('tb1', 'UI: box', terminal('t1', 'done'), terminal('t50', null));
  const grown = {
    spaces: APP.spaces.map((space) => ({
      ...space,
      tabs: space.tabs.map((t) => (t.id === 'tb1' ? split : t)),
    })),
  };

  const { io, calls } = fake({ later: { app: grown } });
  const report = tidyJson(['--apply'], io);

  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
  assert.match(entryOf(report, 't1').outcome, /t1 its tab's panes changed$/);
  assert.equal(report.counts.changed, 1);
});

// S2: --apply with addresses acts on those and nothing else.
test('--apply with addresses acts only on named candidates that still pass', () => {
  const { io, calls } = fake();
  const { text, failed } = tidyReport(['--apply', '--stale-days', '2', 't1', 't4', 't12'], io);
  const report = tidyJson(['--stale-days', '2', 't1', 't4', 't12'], fake().io);

  assert.deepEqual(calls, [['tab.close', { id: 'tb1', confirmed: true }]]);
  assert.equal(entryOf(report, 't2').action, 'not named');
  assert.deepEqual(report.notActed, [
    { address: 't4', why: 'working; confirm the target, then close with --working' },
    { address: 't12', why: 'not an old session tidy would act on' },
  ]);
  assert.match(text, /^named but not acted on$/m);
  assert.match(text, /^ {2}t12: not an old session tidy would act on$/m);
  assert.equal(failed, true);
});

test('the plan line names the exact addresses to apply', () => {
  const lines = tidyReport([], fake().io).text.split('\n');

  assert.match(lines.at(-1), / Run herd tidy --apply t1 t2 t6 t8 t11 to carry it out\.$/);
});

// S3: an `hc attach` view pane is still a pane a tab close would take.
test('a tab with a view pane closes only the candidate pane, and is never put away', () => {
  const app = withExtras(
    tab('tb40', 'old→t3 viewed', terminal('t40', 'idle'), terminal('tv', 'idle'))
  );
  const hc = [{ address: 'tv', agent: 'hc' }];
  const viewed = dropViews(app, hc);
  const closing = fake({ app: viewed });
  const away = fake({ app: viewed });

  tidyReport(['--apply'], closing.io);

  const report = tidyJson(['--apply', '--away'], away.io);

  assert.ok(closing.calls.some(([c, args]) => c === 'pane.close' && args.pane === 'p-t40'));
  assert.ok(!closing.calls.some(([, args]) => args.id === 'tb40'));
  assert.equal(entryOf(report, 't40').why, 'shares its tab with tv, which stays');
  assert.ok(!away.calls.some(([, args]) => args.id === 'tb40'));
});

// S4: what counts as knowing the last prompt.
test('a transcript with no timestamps is unknown; a typed "<" prompt counts', (t) => {
  const box = scratch(t);
  const at = (minutes) => new Date(NOW - minutes * 60000).toISOString();
  const user = (minutes, content) => ({
    type: 'user',
    timestamp: at(minutes),
    message: { content },
  });

  const bare = box.file('bare.jsonl', jsonl({ type: 'summary', summary: 'x' }));
  const typed = box.file('typed.jsonl', jsonl(user(60, 'hi'), user(3, '<div> why is this red')));
  const injected = box.file(
    'injected.jsonl',
    jsonl(user(60, 'hi'), user(3, '<task-notification>x</task-notification>'))
  );

  assert.deepEqual(lastPromptOf(bare, NOW - 15 * 60000), {
    at: null,
    known: false,
    why: 'no timestamped lines in its transcript',
  });
  assert.equal(lastPromptOf(typed, NOW - 15 * 60000).at, NOW - 3 * 60000);
  assert.equal(lastPromptOf(injected, NOW - 15 * 60000).at, NOW - 60 * 60000);
});

// S5: the own-tab check needs to know which terminal is this one.
test('--apply stops when the caller terminal is unknown; plan mode does not', () => {
  const { io, calls } = fake({ self: null });
  const applied = tidyReport(['--apply'], io);
  const planned = tidyReport([], fake({ self: null }).io);

  assert.deepEqual(calls, []);
  assert.match(
    applied.text,
    /^stopped: can't tell which terminal this is \(HC_TERMINAL_ID unset\)/m
  );
  assert.equal(planned.failed, false);
});

// `pgrep -lf -P <claude pid>` from 2026-12-13: Claude Code's git watcher in every session, a
// `cockpit-context-guard await` a holder ran for its successor, and caffeinate mid-turn.
const CHILDREN = new URL('./fixtures/tidy/claude-children-2026-12-13.txt', import.meta.url);
const [WATCHER, AWAIT, CAFFEINATE] = readFileSync(CHILDREN, 'utf8')
  .trimEnd()
  .split('\n')
  .map((line) => line.replace(/^\d+ /, ''));

test("Claude Code's git watcher is recognised whole, and nothing else is", () => {
  assert.equal(isClaudeGitWatcher(WATCHER), true);
  assert.equal(isClaudeGitWatcher(AWAIT), false);
  assert.equal(isClaudeGitWatcher(CAFFEINATE), false);

  // The same wrapper around any other command, or with anything after it, is work.
  assert.equal(isClaudeGitWatcher(WATCHER.replace('fsmonitor--daemon run', 'status')), false);
  assert.equal(isClaudeGitWatcher(`${WATCHER}; sleep 1000`), false);
  assert.equal(isClaudeGitWatcher(WATCHER.replace('/bin/sh -c exec 3<&0', '/bin/sh -c x')), false);
  assert.equal(isClaudeGitWatcher('git fsmonitor--daemon run'), false);
});

test('held work: the 2026-12-13 holders, watcher left out and context-guard await kept', (t) => {
  const box = scratch(t);
  const transcript = box.file(
    's8.jsonl',
    jsonl({ type: 'user', timestamp: '2026-01-01T00:00:00Z' })
  );
  const row = { address: 't8', session: 's8', path: transcript, program: 'claude' };
  const detail = { foreground: { pid: 42 } };
  const guard = guardWith(box, { items: [BASH_ITEM], transcript });

  const children = (...lines) => {
    const listing = box.file(`children-${lines.length}-${lines[0].length}`, lines.join('\n'));

    return {
      lineage: () => ({ argv: [guard] }),
      pgrep: box.script('pgrep', `[ "$1 $2 $3" = "-lf -P 42" ] || exit 3\ncat '${listing}'`),
      projects: box.dir,
    };
  };

  // Six of the eleven tabs tidy skipped had only the watcher; they close now.
  assert.equal(heldWorkOf(row, detail, children(`1196 ${WATCHER}`)), null);

  // The Rex tabs' await is real held work and still holds.
  assert.equal(
    heldWorkOf(row, detail, children(`1196 ${WATCHER}`, `3054 ${AWAIT}`)),
    'processes: zsh'
  );
  assert.equal(
    heldWorkOf(row, detail, children(`1196 ${WATCHER}`, `40774 ${CAFFEINATE}`)),
    'processes: caffeinate'
  );
});

test('--auto closes lineage-confirmed predecessors that pass, with no terminal of its own', () => {
  const { io, calls } = fake({ self: null });
  const report = tidyJson(['--auto'], io);

  assert.equal(report.applied, true);
  assert.deepEqual(report.stopped, []);
  assert.deepEqual(calls.map(([, args]) => args.id).sort(), ['tb1', 'tb2', 'tb6', 'tb8']);

  // Old by name only stays for a person to read back.
  const [legacy] = report.legacy;

  assert.equal(legacy.address, 't11');
  assert.equal(legacy.action, 'skip');
  assert.match(legacy.why, /^old by name only/);

  // Working and holding-live-work predecessors are left as in any tidy.
  assert.equal(verdicts(report).t4, 'skip');
});

test('--auto leaves predecessors that have not handed over yet', () => {
  const lineage = {
    ...MAP,
    t1: record('s1', 'L-box', 1, 'pending_ack'),
    t6: record('s6', 'L-guard', 1, 'tip'),
  };
  const { io, calls } = fake({ lineage });
  const report = tidyJson(['--auto'], io);
  const entry = (address) =>
    report.chains.flatMap((c) => c.predecessors).find((e) => e.address === address);

  assert.match(entry('t1').why, /^lineage state pending_ack; unattended runs close only/);
  assert.match(entry('t6').why, /^lineage state tip; unattended runs close only/);
  assert.deepEqual(calls.map(([, args]) => args.id).sort(), ['tb2', 'tb8']);
});

test('--auto still skips held work, recent prompts, pins and the tab on screen', () => {
  const { io, calls } = fake({
    held: { t8: 'processes: zsh' },
    prompts: { t2: { at: NOW - 60000, known: true } },
    details: { t1: { labels: { 'herdr.pinned': true }, foreground: { pid: 1 } } },
    focus: { ok: true, tab: 'tb6' },
  });

  tidyJson(['--auto'], io);

  assert.deepEqual(calls, []);
});

test('--auto stops on any whole-run check, as --apply does', () => {
  const broken = fake({ inUse: { ok: false, why: 'bosun down' } });
  const unmapped = fake({ lineage: null });

  assert.equal(tidyReport(['--auto'], broken.io).failed, true);
  assert.equal(tidyReport(['--auto'], unmapped.io).failed, true);
  assert.deepEqual([...broken.calls, ...unmapped.calls], []);
});

test('--auto closes at most its limit, oldest generations first', () => {
  const tabs = [];
  const sessions = [];
  const lineage = {};

  for (let g = 1; g <= 11; g += 1) {
    tabs.push(tab(`tb${g}`, 'BIG: chain', terminal(`t${g}`, g === 11 ? 'working' : 'done')));
    sessions.push(session(`t${g}`, `s${g}`));
    lineage[`t${g}`] = record(`s${g}`, 'L-big', g, g === 11 ? 'tip' : 'frozen');
  }

  const app = { spaces: [{ id: 'sp', name: 'big', tabs }] };
  const { io, calls } = fake({ app, feed: { sessions }, lineage });
  const report = tidyJson(['--auto'], io);
  const skipped = report.chains[0].predecessors.filter((e) => e.action === 'skip');

  assert.deepEqual(
    calls.map(([, args]) => args.id),
    ['tb1', 'tb2', 'tb3', 'tb4', 'tb5', 'tb6', 'tb7', 'tb8']
  );
  assert.deepEqual(skipped.map((e) => e.address).sort(), ['t10', 't9']);
  assert.match(skipped[0].why, /over this run's limit of 8/);
});

test('--auto takes no addresses and never puts away', () => {
  const { io, calls } = fake();

  for (const argv of [
    ['--auto', 't1'],
    ['--auto', '--away'],
    ['--auto', '--apply'],
  ]) {
    const { text, failed } = tidyReport(argv, io);

    assert.equal(failed, true);
    assert.match(text, /^usage: herd tidy/);
  }

  assert.deepEqual(calls, []);
});

test('the unattended log keeps what closed or failed and the summary, not skips', () => {
  const { io } = fake({ failing: ['tb2'] });
  const { text } = tidyReport(['--auto'], io);
  const lines = autoLogLines(text);

  assert.ok(lines.some((l) => /t1 .*->\s+closed/.test(l)));
  assert.ok(lines.some((l) => /t2 .*->\s+failed/.test(l)));
  assert.ok(!lines.some((l) => /skip:/.test(l)));
  assert.match(lines.at(-1), /^tidy --auto: closed 3, failed 1/);
});

// A finished session read `minutes` ago and quiet since.
const readFor = (minutes) => ({ read: true, since: NOW - minutes * 60000, why: null });

const finishedEntry = (report, address) => report.read.find((e) => e.address === address);

test('a finished session read for 30 minutes closes; unread ones are not listed', () => {
  const readStates = { t14: readFor(45), t12: readFor(10) };
  const report = tidyJson([], fake({ readStates }).io);

  assert.equal(finishedEntry(report, 't14').action, 'close');
  assert.equal(finishedEntry(report, 't12').action, 'skip');
  assert.match(finishedEntry(report, 't12').why, /^read 10m ago; closes once read 30 minutes/);

  // The other finished sessions are unread: ordinary open tabs.
  assert.deepEqual(report.read.map((e) => e.address).sort(), ['t12', 't14']);
});

test('a read session still running work, prompted lately, pinned or on screen stays', () => {
  const readStates = { t14: readFor(60) };
  const pinned = { t14: { labels: { 'herdr.pinned': true }, foreground: { pid: 1 } } };
  const cases = [
    [{ busy: { t14: 'processes: node' } }, /^still running work \(processes: node\)/],
    [{ prompts: { t14: { at: NOW - 60000, known: true } } }, /^user prompted it/],
    [{ details: pinned }, /^pinned in Herdr.app$/],
    [{ focus: { ok: true, tab: 'tb14' } }, /^on screen in Herdr.app now$/],
  ];

  for (const [options, why] of cases) {
    const { io, calls } = fake({ readStates, ...options });
    const report = tidyJson(['--auto'], io);

    assert.match(finishedEntry(report, 't14').why, why);
    assert.ok(!calls.some(([, args]) => args.id === 'tb14'));
  }
});

test('working and needs-you sessions are never finished, read or not', () => {
  const app = {
    spaces: [
      {
        id: 'sp',
        name: 'p',
        tabs: [
          tab('tb1', 'A', terminal('t1', 'working')),
          tab('tb2', 'B', terminal('t2', 'blocked')),
        ],
      },
    ],
  };
  const feed = { sessions: [session('t1', 's1'), session('t2', 's2')] };
  const readStates = { t1: readFor(60), t2: readFor(60) };
  const { io, calls } = fake({ app, feed, lineage: {}, readStates });
  const report = tidyJson(['--auto'], io);

  assert.deepEqual(report.read, []);
  assert.deepEqual(calls, []);
});

test('--auto closes a read session and logs it so it can be found and resumed', () => {
  const { io, calls, closedLog } = fake({ readStates: { t14: readFor(45) } });

  tidyJson(['--auto'], io);

  assert.ok(calls.some(([command, args]) => command === 'tab.close' && args.id === 'tb14'));

  const entry = closedLog.find((e) => e.address === 't14');

  assert.equal(entry.session, 's14');
  assert.equal(entry.path, '/p/s14.jsonl');
  assert.equal(entry.why, 'finished and read');
  assert.equal(closedLog.find((e) => e.address === 't1').why, 'replaced');
});

test('a lineage hook that prints {} is enough for --auto to close a read session', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'herd-guard-'));

  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const hook = join(dir, 'no-lineage');

  writeFileSync(hook, "#!/bin/sh\necho '{}'\n");
  chmodSync(hook, 0o755);

  const lineage = lineageMap({ argv: [hook] });
  const { io, closedLog } = fake({ lineage, readStates: { t14: readFor(45) } });
  const report = tidyJson(['--auto'], io);

  assert.deepEqual(report.stopped, []);
  // Nothing closes as replaced, not even the tab named old→.
  assert.deepEqual(
    closedLog.map((e) => [e.address, e.why]),
    [['t14', 'finished and read']]
  );
});

test('a read session that moved on between plan and close is left', () => {
  const readStates = { t14: readFor(45) };
  const later = { readStates: { t14: { read: false, since: null, why: 'unread: it moved on' } } };
  const { io, calls } = fake({ readStates, later });
  const report = tidyJson(['--auto'], io);

  assert.ok(!calls.some(([, args]) => args.id === 'tb14'));
  assert.match(
    finishedEntry(report, 't14').outcome,
    /^not done, changed since the plan: t14 unread/
  );
});

// Cursor file and transcript readers, on real files.
function cursorBox(t) {
  const box = scratch(t);
  const turn = (minutes, uuid) =>
    JSON.stringify({ type: 'assistant', uuid, timestamp: new Date(NOW - minutes * 60000) });
  const transcript = (...lines) => box.file(`s-${lines.length}.jsonl`, `${lines.join('\n')}\n`);
  const path = join(box.dir, 'cursor.jsonl');

  return { box, turn, transcript, path, book: () => openBook(path) };
}

// hc get's turn count and Herdr's seen label for one terminal.
const mark = (turn, seen) => ({ turn, labels: { 'herdr.seen': String(seen) } });

test("Herdr's mark is read from hc get; a terminal with no turn yet has none", () => {
  assert.deepEqual(herdrMark(mark(8, 8)), { turn: 8, seen: 8 });
  assert.deepEqual(herdrMark({ turn: 3, labels: {} }), { turn: 3, seen: 0 });
  assert.equal(herdrMark(mark(0, 0)), null);
  assert.equal(herdrMark(null), null);
});

test('the newest turn is the latest timestamped row; untimed metadata does not count', (t) => {
  const { turn, transcript } = cursorBox(t);
  const path = transcript(turn(30, 'a'), turn(20, 'b'), '{"type":"permission-mode"}', 'not json');

  assert.deepEqual(newestTurnOf(path), { at: NOW - 20 * 60000, turn: 'b' });
  assert.equal(newestTurnOf(null), null);
  assert.equal(newestTurnOf('/nonexistent/x.jsonl'), null);
});

// 2026-12-13: hc events showed `turn` bumped when a turn starts (a Codex worker mid first turn:
// working, turn 1, seen 1), so a look while it worked leaves seen == turn after it finishes.
test('a seen mark from a look mid-turn never makes the answer read', (t) => {
  const { turn, transcript, book } = cursorBox(t);
  const row = { address: 't7', session: 's7', path: transcript(turn(40, 'a'), turn(35, 'b')) };
  const state = readStateOf(row, mark(3, 3), { book: book(), now: NOW, idleMs: 0 });

  assert.equal(state.read, false);
  assert.match(state.why, /not provably after its answer; herd ack it/);
  assert.deepEqual(book().cursors, new Map());
});

test('a finished turn herd saw unseen, then seen with the Mac in use, moves the cursor', (t) => {
  const { turn, transcript, book } = cursorBox(t);
  const row = { address: 't7', session: 's7', path: transcript(turn(40, 'a'), turn(35, 'b')) };

  // Finished, its answer not yet looked at: unread, and herd notes it.
  assert.equal(readStateOf(row, mark(3, 2), { book: book(), now: NOW, idleMs: 0 }).read, false);

  // Seen since, with input on the Mac after the note: read from when herd recorded it.
  assert.deepEqual(readStateOf(row, mark(3, 3), { book: book(), now: NOW + 5, idleMs: 1 }), {
    read: true,
    since: NOW + 5,
    how: 'herdr.seen',
    why: null,
  });
  assert.equal(book().cursors.get('s7').turn, 'b');

  // Read again later: since stays at the first record.
  const again = readStateOf(row, mark(3, 3), { book: book(), now: NOW + 99, idleMs: 1 });

  assert.equal(again.since, NOW + 5);

  // A new turn he hasn't looked at: unread, the tab open or closed.
  const moved = { ...row, path: transcript(turn(40, 'a'), turn(35, 'b'), turn(1, 'c')) };

  assert.equal(readStateOf(moved, mark(4, 3), { book: book(), now: NOW, idleMs: 1 }).read, false);
});

test('a seen mark with nobody at the Mac since the note proves nothing', (t) => {
  const { turn, transcript, book } = cursorBox(t);
  const row = { address: 't7', session: 's7', path: transcript(turn(40, 'a')) };

  readStateOf(row, mark(2, 1), { book: book(), now: NOW, idleMs: 0 });

  // The voice operator showed the tab; no key or mouse since: idle longer than the note's age.
  const shown = readStateOf(row, mark(2, 2), { book: book(), now: NOW + 60000, idleMs: 120000 });

  assert.equal(shown.read, false);
  assert.equal(readStateOf(row, mark(2, 2), { book: book(), now: NOW + 60000 }).read, false);
});

test('the cursor stops at what herd saw unseen; rows written after it stay unread', (t) => {
  const { turn, transcript, book } = cursorBox(t);
  const before = transcript(turn(40, 'a'), turn(35, 'b'));
  const after = transcript(turn(40, 'a'), turn(35, 'b'), turn(30, 'c'));

  readStateOf({ address: 't7', session: 's7', path: before }, mark(2, 1), {
    book: book(),
    now: NOW,
    idleMs: 0,
  });

  // The session wrote row c (a background agent's report) before he looked.
  const row = { address: 't7', session: 's7', path: after };
  const state = readStateOf(row, mark(2, 2), { book: book(), now: NOW + 5, idleMs: 1 });

  assert.equal(book().cursors.get('s7').turn, 'b');
  assert.equal(state.read, false);
});

test("Claude's system rows after a turn don't make it unread; future stamps aren't trusted", (t) => {
  const { turn, transcript } = cursorBox(t);
  const system = JSON.stringify({
    type: 'system',
    subtype: 'away_summary',
    timestamp: new Date(NOW),
  });
  const future = JSON.stringify({ type: 'assistant', uuid: 'z', timestamp: new Date(NOW + DAY) });

  assert.equal(newestTurnOf(transcript(turn(40, 'a'), system), NOW).turn, 'a');
  assert.equal(newestTurnOf(transcript(turn(40, 'a'), future), NOW), null);
});

test('the unseen note is per terminal, session and turn', (t) => {
  const { turn, transcript, book } = cursorBox(t);
  const path = transcript(turn(40, 'a'));

  readStateOf({ address: 't7', session: 's7', path }, mark(2, 1), {
    book: book(),
    now: NOW,
    idleMs: 0,
  });

  // Another session in the same terminal (a /clear) at the same turn count proves nothing.
  const other = { address: 't7', session: 's8', path };

  assert.equal(
    readStateOf(other, mark(2, 2), { book: book(), now: NOW + 5, idleMs: 1 }).read,
    false
  );
});

test('ack moves the cursor by hand; a stale advance never moves it back', (t) => {
  const { path, book } = cursorBox(t);
  const open = book();
  const options = { how: 'ack', terminal: 't7', now: NOW };

  advanceCursor(open, 's7', { at: NOW - 1000, turn: 'b' }, options);
  advanceCursor(open, 's7', { at: NOW - 5000, turn: 'a' }, options);

  assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 1);
  assert.equal(book().cursors.get('s7').turn, 'b');
  assert.equal(book().cursors.get('s7').how, 'ack');
});

test('a session with no session id or no readable transcript is never read', (t) => {
  const { book } = cursorBox(t);
  const context = { book: book(), now: NOW, idleMs: 0 };

  assert.equal(readStateOf({ address: 't7', session: null }, mark(3, 3), context).read, false);
  assert.equal(
    readStateOf({ address: 't7', session: 's7', path: null }, mark(3, 3), context).read,
    false
  );
});

test('--auto leaves a replaced session that moved in the last 30 minutes', () => {
  const feed = {
    sessions: FEED.sessions.map((x) => (x.address === 't1' ? { ...x, mtime: NOW - 60000 } : x)),
  };
  const { io, calls } = fake({ feed });
  const report = tidyJson(['--auto'], io);

  assert.match(entryOf(report, 't1').why, /^replaced, last moved 1m ago; closes 30 minutes after/);
  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
});

test('--auto closes no more than what is left of the hourly budget', () => {
  const { io, calls } = fake({ closedRecently: 22 });

  tidyJson(['--auto'], io);

  assert.equal(calls.length, 2);

  const spent = fake({ closedRecently: 24 });

  tidyJson(['--auto'], spent.io);

  assert.deepEqual(spent.calls, []);
});

test('a bare --apply never takes a read session; by name or under --auto it can', () => {
  const readStates = { t14: readFor(45) };
  const bare = fake({ readStates });
  const named = fake({ readStates });

  tidyJson(['--apply'], bare.io);
  tidyJson(['--apply', 't14'], named.io);

  assert.ok(!bare.calls.some(([, args]) => args.id === 'tb14'));
  assert.deepEqual(named.calls, [['tab.close', { id: 'tb14', confirmed: true }]]);
});

test('step one leaves what another session asked for, a question, or an unknown asker', () => {
  const readStates = { t5: readFor(45), t14: readFor(45), t12: readFor(45) };
  const prompts = {
    t5: { at: null, known: true },
    t14: { at: NOW - DAY, known: true, from: 't3nk' },
  };
  const report = tidyJson(['--auto'], fake({ readStates, prompts, asking: ['t12'] }).io);
  const why = (address) => finishedEntry(report, address).why;

  assert.match(why('t5'), /^can't tell who asked for its last turn/);
  assert.equal(why('t14'), 'asked by t3nk; its result goes back there');
  assert.equal(why('t12'), 'its last answer asks a question');
});

test('a read tip waits while older generations of its line are open', () => {
  const readStates = { t3: readFor(45) };
  const app = structuredClone(APP);

  app.spaces[0].tabs[2].terminals[0].status = 'idle';

  const report = tidyJson(['--auto'], fake({ app, readStates }).io);

  assert.match(finishedEntry(report, 't3').why, /^older generations still open: t1, t2/);
});

test('the close log says how to bring a session back', () => {
  const { io, closedLog } = fake({ readStates: { t14: readFor(45) } });

  tidyJson(['--auto'], io);

  const entry = closedLog.find((e) => e.address === 't14');

  assert.equal(entry.resume, 'claude --resume s14');
  assert.equal(entry.why, 'finished and read');
});

test('a read session that started running something since the plan is left', () => {
  const readStates = { t14: readFor(45) };
  const { io, calls } = fake({ readStates });
  let checks = 0;
  const busyLater = (row) =>
    row.address === 't14' && (checks += 1) > 1 ? 'processes: node' : null;
  const report = tidyJson(['--auto'], { ...io, busyWork: busyLater });

  assert.ok(!calls.some(([, args]) => args.id === 'tb14'));
  assert.match(finishedEntry(report, 't14').outcome, /still running work \(processes: node\)/);
});

test('a prompt sent by another session names it as the asker', (t) => {
  const box = scratch(t);
  const sent = {
    type: 'user',
    timestamp: new Date(NOW - 60000).toISOString(),
    message: { role: 'user', content: '<hc from="t3nk">From Nathan: go on</hc>' },
  };
  const path = box.file('sent.jsonl', jsonl(sent));

  assert.equal(lastPromptOf(path, NOW - 15 * 60000).from, 't3nk');
});

test('scheduled work and a closing question are read from the transcript', (t) => {
  const box = scratch(t);
  const said = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const tool = (name) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name }] },
  });
  const looping = box.file('loop.jsonl', jsonl(tool('ScheduleWakeup'), said('Next pass in 20m.')));
  const asking = box.file('ask.jsonl', jsonl(said('Ship it, or wait for review?')));

  assert.deepEqual(pendingOf(looping), { scheduled: ['ScheduleWakeup'], asks: false });
  assert.deepEqual(pendingOf(asking), { scheduled: [], asks: true });
  assert.deepEqual(pendingOf(join(box.dir, 'missing.jsonl')).scheduled, ['transcript unreadable']);
});

test('the hourly count reads the close log', (t) => {
  const box = scratch(t);
  const log = box.file('closed.jsonl', jsonl({ at: NOW - 2 * 3600000 }, { at: NOW - 60000 }));

  assert.equal(closedSince(NOW - 3600000, log), 1);
  assert.equal(closedSince(NOW, join(box.dir, 'none.jsonl')), 0);
});

// 2026-12-13, compaction trial: sessions stop rotating, so one long-lived session finishes many
// things. Each new answer past the cursor makes it unread again until that one is seen.
test('a long-lived session turns unread at every new answer and read once each is seen', (t) => {
  const { turn, transcript, book } = cursorBox(t);
  const rows = [turn(90, 'a1')];
  const look = (turns, seen, minute) =>
    readStateOf({ address: 't7', session: 's7', path: transcript(...rows) }, mark(turns, seen), {
      book: book(),
      now: NOW + minute * 60000,
      idleMs: 1,
    }).read;

  for (let n = 1; n <= 4; n += 1) {
    rows.push(turn(90 - n * 10, `answer-${n}`));

    // Finished, not yet looked at: unread, and herd notes the turn.
    assert.equal(look(n, n - 1, n * 10), false, `turn ${n} unseen`);

    // Opened afterwards with the Mac in use: read up to this answer.
    assert.equal(look(n, n, n * 10 + 1), true, `turn ${n} seen`);
  }

  assert.equal(book().cursors.get('s7').turn, 'answer-4');
});

test('the cursor and the close and settle logs are readable by their owner only', (t) => {
  const box = scratch(t);
  const state = join(box.dir, 'fresh/state');
  const at = (name) => join(state, name);
  const modeOf = (path) => (statSync(path).mode & 0o777).toString(8);
  const read = { how: 'ack', terminal: 't7', now: NOW };

  advanceCursor(openBook(at('cursor.jsonl')), 's7', { at: NOW, turn: 'a' }, read);
  recordClosed({ at: NOW, session: 's7' }, at('closed.jsonl'));
  recordSettled({ at: NOW, tabId: 'b1' }, at('settled.jsonl'));

  assert.equal(modeOf(state), '700');

  for (const name of ['cursor.jsonl', 'closed.jsonl', 'settled.jsonl']) {
    assert.equal(modeOf(at(name)), '600', name);
  }
});

// 2026-12-13, 17:16: herd-gc closed 1 tab in an hour. 33 Codex sessions and 3 Claude sessions
// were "still running work" for nothing but MCP servers and Codex's own helpers.
const PLUMBING = new URL('./fixtures/tidy/plumbing-children-2026-12-13.txt', import.meta.url);

test('MCP servers and Codex helpers are plumbing; any other child is work', (t) => {
  const box = scratch(t);
  const listing = readFileSync(PLUMBING, 'utf8');
  const commands = listing
    .trimEnd()
    .split('\n')
    .map((line) => line.replace(/^\d+ /, ''));

  for (const command of commands) {
    assert.equal(isSessionPlumbing(command), true, command);
  }

  const servers = [
    'npm exec mcp-remote https://example.com/mcp',
    'npx -y @example/weather-mcp@latest --stdio',
    'uvx mcp-server-git --repository /code/atlas',
    'node /code/node_modules/.bin/mcp-remote https://example.com',
    '/opt/homebrew/bin/mcp-proxy --port 1',
    'uv tool uvx mcp-server-git --repository /code/atlas',
    '/opt/homebrew/bin/uv tool uvx weather-mcp@latest',
    'python3.12 -m mcp_server_git --repository /code/atlas',
    '/home/x/.venv/bin/python /home/x/.venv/bin/mcp-server-git',
    '/home/x/.local/bin/mcp-server-git',
    'docker run -i --rm mcp/github',
    'docker run -i --rm -e API_KEY mcp/github stdio',
  ];

  for (const command of servers) {
    assert.equal(isSessionPlumbing(command), true, command);
  }

  // mcp in a folder name or an argument, or in a name that may be a job's.
  const jobs = [
    'node train.mjs',
    'python3 compute_mcpx.py',
    'caffeinate -i -t 300',
    AWAIT,
    '/bin/zsh -c cd /code/weather-mcp && npm run migrate',
    '/bin/zsh -c mcp-server',
    'node /code/weather-mcp/migrate.mjs',
    'node /code/mcp-server/migrate.mjs',
    'node /code/mcp-server',
    'node ./mcp/server.mjs',
    'node --require mcp-remote train.mjs',
    'npm run migrate --prefix /code/mcp',
    'npx --package mcp-remote train',
    'npx /code/weather-mcp',
    'npx ./weather-mcp',
    'npx packages/weather-mcp',
    'npx file:weather-mcp',
    'uv run ~/code/weather-mcp',
    'uv tool uvx /code/weather-mcp',
    'uv tool uvx --from mcp-server-git train',
    'python /code/mcp-server-git/train.py',
    'python -m train.mcp_server_data',
    'node mcp-server-migrate.mjs',
    '/code/my/mcp job/run.sh',
    '/code/mcp-server-git run',
    'docker run -i --rm -v /code/mcp/data:/data train',
    'docker run -e A=b mcp/x train',
    'docker run --rm train mcp/github',
    'docker build mcp/github',
    'pytest tests/mcp/',
    'pytest mcp',
    'python train_mcp.py',
    'python -m train_mcp',
    'node mcp-migrate.mjs',
  ];

  for (const work of jobs) {
    assert.equal(isSessionPlumbing(work), false, work);
  }

  const row = { address: 't1', session: 's1', path: null, program: 'codex' };
  const pgrep = (text) => box.script('pgrep', `cat <<'EOF2'\n${text}\nEOF2`);
  const tools = (text) => ({ lineage: () => null, pgrep: pgrep(text), projects: box.dir });

  assert.equal(busyWorkOf(row, { foreground: { pid: 42 } }, tools(listing.trimEnd())), null);
  assert.equal(
    busyWorkOf(row, { foreground: { pid: 42 } }, tools(`${listing.trimEnd()}\n9 node train.mjs`)),
    'processes: node'
  );
});

// 2026-12-21: a child started as `python3 -c` with a script of several lines read as one process
// per line in the unattended log, each named for a line of the script ("for", "if", "EOF").
test('a command line that runs over several lines is one child, and never plumbing', (t) => {
  const box = scratch(t);
  const row = { address: 't1', session: 's1', path: null, program: 'codex' };
  const detail = { foreground: { pid: 42 } };
  const pgrep = (text) => box.script('pgrep', `cat <<'EOF2'\n${text}\nEOF2`);
  const tools = (text) => ({ lineage: () => null, pgrep: pgrep(text), projects: box.dir });

  const script = [
    '7 python3 -c import time',
    'for row in rows:',
    '    if row.get("content"):',
    '        time.sleep(6)',
  ].join('\n');

  assert.equal(busyWorkOf(row, detail, tools(script)), 'processes: python3');
  assert.equal(
    busyWorkOf(row, detail, tools(`${script}\n9 node train.mjs`)),
    'processes: python3, node'
  );

  // On one line this is an MCP server; a script that only starts like one is still work.
  assert.equal(busyWorkOf(row, detail, tools('7 node mcp-server.mjs')), null);
  assert.equal(
    busyWorkOf(row, detail, tools('7 python3 -c import mcp\nrun_training()')),
    'processes: python3'
  );

  // A listing that doesn't start with a pid can't be read, and unreadable counts as work.
  assert.equal(busyWorkOf(row, detail, tools('for row in rows:')), "can't read its processes");
});

test('a wakeup is pending until its delay has passed; a stop or a fired one is not', (t) => {
  const box = scratch(t);
  const wake = (minutesAgo, input) => ({
    type: 'assistant',
    timestamp: new Date(NOW - minutesAgo * 60000).toISOString(),
    message: { content: [{ type: 'tool_use', name: 'ScheduleWakeup', input }] },
  });
  const pending = (...rows) =>
    pendingOf(box.file(`w${rows.length}-${Math.random()}.jsonl`, jsonl(...rows)), NOW).scheduled;

  assert.deepEqual(pending(wake(5, { delaySeconds: 1200 })), ['ScheduleWakeup']);
  assert.deepEqual(pending(wake(180, { delaySeconds: 1200 })), []);
  assert.deepEqual(pending(wake(5, { delaySeconds: 1200 }), wake(1, { stop: true })), []);
  assert.deepEqual(pending(wake(5, {})), ['ScheduleWakeup']);
});

test('the pass log groups skips by reason with counts', () => {
  const readStates = { t12: readFor(10), t14: readFor(45) };
  const { io } = fake({ readStates, busy: { t14: 'processes: node' } });
  const { text } = tidyReport(['--auto'], io);
  const skips = autoLogLines(text).find((line) => line.startsWith('skips:'));

  assert.match(skips, /still running work \(processes\)/);
  assert.match(skips, /1 read under 30 minutes ago/);
});

// Settle first (`--settle-hours`): what tidy would close is settled; a settled tab closes later.

const HOUR = 60 * 60000;

// APP with these tab ids settled, and the window the re-check reads the same unless a test says.
function withSettled(...ids) {
  const spaces = APP.spaces.map((space) => ({
    ...space,
    tabs: space.tabs.map((t) => (ids.includes(t.id) ? { ...t, settled: true } : t)),
  }));

  return { spaces };
}

const settleEntry = (tabId, session, hoursAgo) => ({
  at: NOW - hoursAgo * HOUR,
  how: 'settled',
  tabId,
  session,
});

const allEntries = (report) => [
  ...report.chains.flatMap((c) => c.predecessors),
  ...report.legacy,
  ...report.read,
];

const settleEntryOf = (report, address) => allEntries(report).find((e) => e.address === address);

test('--settle-hours settles what --auto would close, and closes nothing yet', () => {
  const readStates = { t14: readFor(45) };
  const { io, calls, closedLog, settledLog } = fake({ self: null, readStates });
  const report = tidyJson(['--auto', '--settle-hours', '4'], io);

  assert.equal(report.mode, 'settle');
  assert.deepEqual(calls.map(([command]) => command).sort(), Array(5).fill('tab.settle'));
  assert.deepEqual(calls.map(([, args]) => args.id).sort(), ['tb1', 'tb14', 'tb2', 'tb6', 'tb8']);
  assert.deepEqual(closedLog, []);
  assert.deepEqual(settledLog.map((e) => [e.tabId, e.how, e.session]).sort(), [
    ['tb1', 'settled', 's1'],
    ['tb14', 'settled', 's14'],
    ['tb2', 'settled', 's2'],
    ['tb6', 'settled', 's6'],
    ['tb8', 'settled', 's8'],
  ]);
  assert.equal(settleEntryOf(report, 't14').outcome, 'settled');
  assert.equal(report.counts.settled, 5);
});

test('a tab tidy settled closes once it has stayed settled the whole time', () => {
  const app = withSettled('tb1', 'tb2');
  const settledBefore = [settleEntry('tb1', 's1', 5), settleEntry('tb2', 's2', 1)];
  const { io, calls, closedLog } = fake({ app, settledBefore });
  const report = tidyJson(['--auto', '--settle-hours', '4'], io);

  assert.ok(calls.some(([command, args]) => command === 'tab.close' && args.id === 'tb1'));
  assert.ok(!calls.some(([, args]) => args.id === 'tb2'));
  assert.equal(settleEntryOf(report, 't1').outcome, 'closed');
  assert.equal(settleEntryOf(report, 't2').why, 'settled 1h ago; closes after 4h settled');
  assert.deepEqual(
    closedLog.map((e) => e.address),
    ['t1']
  );
});

test('a settled tab that moved since it was settled starts its clock again', () => {
  const readStates = { t14: readFor(45) };
  const app = withSettled('tb14');
  // Settled two days ago; its session last moved a day ago.
  const settledBefore = [settleEntry('tb14', 's14', 48)];
  const { io, calls } = fake({ app, readStates, settledBefore });
  const report = tidyJson(['--auto', '--settle-hours', '30'], io);

  assert.ok(!calls.some(([, args]) => args.id === 'tb14'));
  assert.equal(settleEntryOf(report, 't14').why, 'moved 24h ago; closes after 30h settled');
});

test('a tab tidy settled that the user brought back stays until it moves again', () => {
  const settledBefore = [settleEntry('tb1', 's1', 2), settleEntry('tb14', 's14', 48)];
  const readStates = { t14: readFor(45) };
  const { io, calls } = fake({ settledBefore, readStates });
  const report = tidyJson(['--auto', '--settle-hours', '4'], io);

  // t1 hasn't moved since tidy settled it: brought back by hand, left in the lists.
  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
  assert.match(settleEntryOf(report, 't1').why, /^brought back after tidy settled it/);

  // t14 moved after its settle, so it is an ordinary candidate again.
  assert.ok(calls.some(([command, args]) => command === 'tab.settle' && args.id === 'tb14'));
});

test('a ledger entry from another session in the same tab does not count', () => {
  const app = withSettled('tb1');
  const settledBefore = [settleEntry('tb1', 's-other', 9)];
  const { io, calls, settledLog } = fake({ app, settledBefore });
  const report = tidyJson(['--auto', '--settle-hours', '4'], io);

  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
  assert.match(settleEntryOf(report, 't1').why, /^settled by hand/);
  assert.deepEqual(
    settledLog.filter((e) => e.tabId === 'tb1').map((e) => e.how),
    ['seen settled']
  );
});

test('a tab settled by hand starts its clock when tidy first sees it', () => {
  const app = withSettled('tb1');
  const { io, calls, settledLog } = fake({ app });
  const report = tidyJson(['--auto', '--settle-hours', '4'], io);

  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
  assert.equal(
    settleEntryOf(report, 't1').why,
    'settled by hand; closes 4h from now if nothing moves'
  );
  assert.deepEqual(settledLog.find((e) => e.tabId === 'tb1').how, 'seen settled');

  // A preview records nothing.
  const preview = fake({ app });

  tidyJson(['--settle-hours', '4'], preview.io);
  assert.deepEqual(preview.settledLog, []);
});

test('settles still happen when the hourly close budget is spent; closes wait', () => {
  const app = withSettled('tb1');
  const settledBefore = [settleEntry('tb1', 's1', 5)];
  const { io, calls } = fake({ app, settledBefore, closedRecently: 24 });
  const report = tidyJson(['--auto', '--settle-hours', '4'], io);

  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
  assert.match(settleEntryOf(report, 't1').why, /^over this run's limit of 0/);
  assert.ok(calls.some(([command, args]) => command === 'tab.settle' && args.id === 'tb2'));
});

test('a settled tab brought back between plan and close is left', () => {
  const app = withSettled('tb1');
  const settledBefore = [settleEntry('tb1', 's1', 5)];
  const { io, calls } = fake({ app, settledBefore, later: { app: APP } });
  const report = tidyJson(['--auto', '--settle-hours', '4'], io);

  assert.ok(!calls.some(([, args]) => args.id === 'tb1'));
  assert.match(settleEntryOf(report, 't1').outcome, /brought back since the plan$/);
});

test('an unreadable settle ledger stops the whole run', () => {
  const { io, calls } = fake({ settledBefore: new Error('EACCES') });
  const { failed, text } = tidyReport(['--auto', '--settle-hours', '4'], io);

  assert.equal(failed, true);
  assert.deepEqual(calls, []);
  assert.match(text, /^stopped: .*can't read settled\.jsonl \(EACCES\)/m);
});

test('--settle-hours is for unattended runs and previews only', () => {
  for (const argv of [
    ['--settle-hours', '4', '--apply'],
    ['--settle-hours', '4', '--away'],
    ['--settle-hours', '0'],
    ['--settle-hours', 'soon'],
  ]) {
    assert.equal(tidyReport(argv, fake().io).failed, true, argv.join(' '));
  }

  const { text } = tidyReport(['--settle-hours', '4'], fake().io);

  // A preview lists old-by-name tabs too, as tidy's plain preview does.
  assert.match(text, /^tidy plan: 5 to settle, 0 to close, 1 skipped/m);
  assert.match(text, /herd tidy --auto --settle-hours 4 carries it out\.$/m);
});

test('the unattended log keeps settles and the settle-first summary', () => {
  const app = withSettled('tb1');
  const settledBefore = [settleEntry('tb1', 's1', 5)];
  const { io } = fake({ app, settledBefore });
  const lines = autoLogLines(tidyReport(['--auto', '--settle-hours', '4'], io).text);

  assert.ok(lines.some((line) => /t2 .*->\s+settled$/.test(line)));
  assert.ok(lines.some((line) => /t1 .*->\s+closed$/.test(line)));
  assert.match(lines.at(-1), /^tidy --auto: settled 3, closed 1, failed 0/);
});

test('mcp run and mcp dev keep the session open even behind a runner', (t) => {
  const box = scratch(t);
  const row = { session: 's1', program: 'codex' };
  const detail = { foreground: { pid: 42 } };

  for (const command of [
    'mcp run task.py',
    '/usr/local/bin/mcp run task.py',
    'python -m mcp run task.py',
    'uvx mcp run task.py',
    'uvx mcp@1.2.3 run task.py',
    'npx mcp@latest run task.py',
    'uv run mcp run task.py',
    'node /code/node_modules/.bin/mcp run check',
    'mcp dev server.py',
    'uvx mcp dev server.py',
    'uv run mcp dev server.py',
    'python -m mcp dev server.py',
    '/usr/local/bin/mcp dev server.py',
    'uvx mcp@1.2.3 dev server.py',
  ]) {
    const tools = { pgrep: box.script('pgrep', `echo '9 ${command}'`) };

    assert.match(busyWorkOf(row, detail, tools) ?? '', /^processes:/, command);
  }
});

test('tidy recognizes named MCP packages without treating arbitrary jobs as servers', () => {
  for (const program of [
    'npx -y @modelcontextprotocol/server-filesystem /fixture',
    'npm exec -- @modelcontextprotocol/server-memory@latest',
    'pnpm dlx @modelcontextprotocol/server-everything',
    'yarn dlx weather-mcp',
    'bun x mcp-remote https://example.org',
    'uvx --from mcp-server-git mcp-server-git',
  ]) {
    assert.equal(isSessionPlumbing(program), true, program);
  }

  for (const program of [
    'npx @example/server-filesystem',
    'npx @modelcontextprotocol/build',
    'pnpm run weather-mcp',
    'yarn dlx --package weather-mcp train',
    'uvx --from mcp-server-git train',
    'node /code/@modelcontextprotocol/server-filesystem/build.mjs',
  ]) {
    assert.equal(isSessionPlumbing(program), false, program);
  }
});

test('the tidy loop shows a failed listing instead of claiming it looked', () => {
  const message = 'herdr is not running or unreadable (put hc on PATH)';

  assert.deepEqual(autoLogLines(message, 5), [message]);
  assert.deepEqual(autoLogLines('no old sessions to tidy', 0), []);
  assert.deepEqual(autoLogLines('stopped: no hook', 1), ['stopped: no hook']);
});
