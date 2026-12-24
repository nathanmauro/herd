// Join terminal and transcript records, then plan actions without performing I/O.
import { oneLine, placeOf } from './print.mjs';

// Herdr.app's own statuses, in the order they're read out.
export const STATUS_ORDER = ['blocked', 'working', 'done', 'idle'];

const STATUS_WORD = {
  blocked: 'needs you',
  working: 'working',
  done: 'done',
  idle: 'idle',
};

// Legacy rotations marked replaced tabs in their titles. Newer ones retain the original
// title and record the generation in the lineage map.
const LEGACY_OLD = /^(old|hold)→/;
const LEGACY_HOLD = /^hold→/;

const DAY_MS = 24 * 3600 * 1000;

const AGENT_APPS = new Set(['claude-code', 'codex', 'antigravity']);

// Statuses a close leaves alone unless the operator confirms the target first.
const LIVE = new Set(['working', 'blocked']);

/**
 * The window without its view panes. `hc attach` passes on the status of the terminal it shows,
 * so a view of a Claude would read as a second session; `hc ls` still says it's only hc. Each tab
 * keeps the addresses it dropped as `views`: they are still panes a tab close would take.
 */
export function dropViews(app, terminals) {
  const views = new Set(terminals.filter((t) => t.agent === 'hc').map((t) => t.address));

  const keep = (tab) => {
    const all = tab.terminals ?? [];
    const shown = all.filter((t) => views.has(t.terminal)).map((t) => t.terminal);

    return { ...tab, terminals: all.filter((t) => !views.has(t.terminal)), views: shown };
  };

  const spaces = (app?.spaces ?? []).map((s) => ({ ...s, tabs: (s.tabs ?? []).map(keep) }));

  return { ...app, spaces };
}

/**
 * The window with what hc sees in front of each terminal (`hc ls` `agent`) as `foreground`:
 * Herdr.app keeps an agent's label after the agent quits, hc sees the shell come back.
 */
export function withForeground(app, terminals) {
  const fronts = new Map(terminals.map((t) => [t.address, t.agent ?? null]));
  const mark = (t) => ({ ...t, foreground: fronts.get(t.terminal) ?? null });
  const tabs = (space) =>
    (space.tabs ?? []).map((t) => ({ ...t, terminals: (t.terminals ?? []).map(mark) }));
  const spaces = (app?.spaces ?? []).map((s) => ({ ...s, tabs: tabs(s) }));

  return { ...app, spaces };
}

/**
 * One row per terminal in the window, with its tab, pane and transcript. `lineage` is
 * the lineage hook's terminal map (`terminals --json`); without it only legacy names mark old tabs.
 */
export function rowsOf(app, feed, lineage = null) {
  const byAddress = new Map((feed?.sessions ?? []).map((s) => [s.address, s]));
  const found = [];

  for (const space of app?.spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      const terminals = tab.terminals ?? [];

      for (const t of terminals) {
        const session = byAddress.get(t.terminal);
        const raw = lineage?.[t.terminal];
        const record = confirmedRecord(raw, session);
        const unmatched = raw && !record ? unmatchedWhy(raw, session) : null;

        found.push({ space, tab, t, siblings: terminals.length, session, record, unmatched });
      }
    }
  }

  const newest = newestOpen(found.map((f) => f.record));

  return found.map((f) => {
    const record = withNewest(f.record, newest);

    return { ...rowOf(f.space, f.tab, f.t, f.siblings, f.session, record), unmatched: f.unmatched };
  });
}

/** The highest generation the map records for each lineage, open or not. */
export function newestGenerations(lineage) {
  return highestByLineage(Object.values(lineage ?? {}).filter(isChainRecord));
}

// The highest generation on screen for each lineage. The map's newest may be closed or its
// terminal reused; measuring against it would leave a chain with no visible tab at all.
function newestOpen(records) {
  return highestByLineage(records.filter(Boolean));
}

function highestByLineage(records) {
  const newest = new Map();

  for (const record of records) {
    newest.set(record.lineage, Math.max(newest.get(record.lineage) ?? 0, record.generation));
  }

  return newest;
}

const isChainRecord = (record) => Boolean(record?.lineage) && Number.isInteger(record.generation);

// The map's record for a terminal, only when the session on screen is the one it names: the map
// keeps terminals long closed, and an address may come back holding another session.
function confirmedRecord(record, session) {
  if (!record || !session?.id || record.session !== session.id) {
    return null;
  }

  if (!isChainRecord(record)) {
    return null;
  }

  return {
    lineage: record.lineage,
    generation: record.generation,
    state: record.state ?? null,
  };
}

// Why a record the map holds for a terminal wasn't taken. Its name alone then can't make the tab
// old for tidy: the record says the lineage hook knew this terminal, and not as this session.
function unmatchedWhy(raw, session) {
  if (!session?.id) {
    return "the lineage hook has a record for it, but its live session can't be read";
  }

  if (raw.session !== session.id) {
    const named = String(raw.session ?? '?').slice(0, 8);
    const live = session.id.slice(0, 8);

    return `the lineage hook's record for it names session ${named}, not the live ${live}`;
  }

  return "the lineage hook's record for it is malformed";
}

function withNewest(record, newest) {
  if (!record) {
    return null;
  }

  return {
    id: record.lineage,
    generation: record.generation,
    newest: newest.get(record.lineage),
    state: record.state,
  };
}

// Old when its lineage has a newer generation open; a lineage's newest open is never old,
// whatever its tab is called. With no confirmed record the legacy name is all there is.
function isSuperseded(name, lineage) {
  if (lineage) {
    return lineage.generation < lineage.newest;
  }

  return LEGACY_OLD.test(name);
}

function rowOf(space, tab, terminal, siblings, session, lineage) {
  const name = tab.name ?? '';

  return {
    address: terminal.terminal,
    pane: terminal.pane,
    app: terminal.app ?? null,
    status: terminal.status ?? null,
    space: space.name ?? '',
    tab: name,
    tabId: tab.id,
    alone: siblings === 1,
    // `hc attach` view panes in the same tab (see dropViews).
    views: tab.views ?? [],
    settled: tab.settled === true,
    superseded: isSuperseded(name, lineage),
    // Kept a background job alive for its successor; `.holding` is never cleared, so it may not.
    holding: lineage?.state === 'holding' || LEGACY_HOLD.test(name),
    session: session?.id ?? null,
    lineage,
    // What hc sees in front ("claude-code", "zsh"), when herd.mjs read it.
    foreground: terminal.foreground ?? null,
    path: session?.path ?? null,
    program: session?.program ?? null,
    // When it last did something; herd.mjs swaps in the newest row timestamp it reads.
    at: session?.mtime ?? 0,
  };
}

export const isAgent = (row) => AGENT_APPS.has(row.app);

const rank = (status) => {
  const i = STATUS_ORDER.indexOf(status);

  return i < 0 ? STATUS_ORDER.length : i;
};

/** Needs-you first, then working, done, idle; most recently active first within each. */
export function ordered(rows) {
  return [...rows].sort((a, b) => rank(a.status) - rank(b.status) || b.at - a.at);
}

/** "4m", "3h", "2d" since `ms`, or "" when unknown. */
export function ago(ms, now) {
  if (!ms) {
    return '';
  }

  const minutes = Math.max(0, Math.round((now - ms) / 60000));

  if (minutes < 1) {
    return 'now';
  }

  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.round(minutes / 60);

  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** The spoken summary: "34 sessions: 2 need you, 3 working, 2 done, 27 idle; 9 old tabs." */
export function summaryOf(rows) {
  const count = (status) => rows.filter((r) => r.status === status).length;
  const parts = STATUS_ORDER.map((s) => [count(s), STATUS_WORD[s]]).filter(([n]) => n > 0);
  const old = rows.filter((r) => r.superseded).length;
  const head = `${rows.length} session${rows.length === 1 ? '' : 's'}`;
  const body = parts.map(([n, word]) => `${n} ${word}`).join(', ');
  const tail = old ? `; ${old} old tab${old === 1 ? '' : 's'}` : '';

  return `${head}: ${body || 'none'}${tail}.`;
}

/** One line per session: address, where, status, age, and old / away marks. */
export function lineOf(row, now) {
  const marks = [row.superseded ? 'old' : null, row.settled ? 'away' : null].filter(Boolean);
  const status = STATUS_WORD[row.status] ?? row.app ?? '?';
  const age = ago(row.at, now);
  const tail = [status, age, ...marks].filter(Boolean).join(' · ');

  return `${row.address}  ${placeOf(row)}  ${tail}`;
}

/**
 * How to close `addresses`: one `tab.close` for a tab whose every terminal is named, else one
 * `pane.close` per terminal. Refuses what isn't in the window, the operator's own terminal,
 * the sessions the protect hook names (`inUse`: one id or a list), and working or needs-you
 * sessions or a holder whose job still runs (`row.heldWork`) unless `working` is set.
 * `countViews` keeps a tab with a view pane from closing whole, so only the named panes go.
 */
export function closePlan(rows, addresses, options = {}) {
  const { working = false, self = null, inUse = null, countViews = false } = options;
  const { taken, refused } = vet(rows, addresses, { working, self, inUse });
  const steps = [];

  for (const [tabId, picked] of groupByTab(taken)) {
    // With `countViews`, a view pane in the tab keeps it from closing whole.
    const viewed = countViews && picked[0].views?.length > 0;
    const whole = !viewed && rows.filter((r) => r.tabId === tabId).length === picked.length;

    if (whole) {
      steps.push(step('tab.close', { id: tabId, confirmed: true }, picked));
    } else {
      steps.push(...picked.map((r) => step('pane.close', { pane: r.pane }, [r])));
    }
  }

  return { steps, refused };
}

/**
 * Puts the tabs holding `addresses` away (`tab.settle`): out of the lists, still running. A
 * working or needs-you session may go too unless `working` is false.
 */
export function awayPlan(rows, addresses, { working = true, self = null, inUse = null } = {}) {
  const { taken, refused } = vet(rows, addresses, { working, self, inUse });
  const steps = [...groupByTab(taken)].map(([id, picked]) => step('tab.settle', { id }, picked));

  return { steps, refused };
}

function vet(rows, addresses, { working, self, inUse }) {
  const taken = [];
  const refused = [];

  for (const address of new Set(addresses)) {
    const row = rows.find((r) => r.address === address);
    const why = refusal(row, { working, self, inUse });

    if (why) {
      refused.push({ address, why });
    } else {
      taken.push(row);
    }
  }

  return { taken, refused };
}

function refusal(row, { working, self, inUse }) {
  if (!row) {
    return 'not in the window';
  }

  if (row.address === self) {
    return "that's this session";
  }

  if (isInUseRow(row, inUse)) {
    return 'in use (protect hook); leave it open';
  }

  if (LIVE.has(row.status) && !working) {
    return `${STATUS_WORD[row.status]}; confirm the target, then close with --working`;
  }

  // A holder's background job dies with it and its successor's watcher reads LOST.
  if (row.holding && row.heldWork && !working) {
    return `still holding live work (${row.heldWork}); close it once that ends`;
  }

  return null;
}

// `inUse` is one id or a list of them: the terminal, pane or session the protect hook names. Under
// herdr-core its pane_id is the terminal address; the pane and session are matched as well so a
// differently shaped id can't slip past.
function isInUseRow(row, inUse) {
  const ids = [inUse].flat().filter(Boolean);

  return [row.address, row.pane, row.session].some((id) => id && ids.includes(id));
}

function groupBy(rows, keyOf) {
  const groups = new Map();

  for (const row of rows) {
    const key = keyOf(row);

    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  return groups;
}

const groupByTab = (rows) => groupBy(rows, (r) => r.tabId);

const step = (command, args, rows) => ({
  command,
  args,
  addresses: rows.map((r) => r.address),
  label: rows.map((r) => `${r.address} ${placeOf(r)}`).join(', '),
});

/**
 * What `herd tidy` does: every old agent session goes through tidy's own checks, then the close
 * gate (the put-away one with `away`), grouped by chain behind the session kept; tabs old by
 * their legacy name alone come after. Agents that quit to a shell and sessions idle `staleDays`
 * or more are only listed, for the user to decide.
 *
 * Tidy acts in a batch, so it fails closed: whatever it can't confirm is a skip with a reason.
 * herd.mjs puts what it read on each row first: `pinned` (true, false, or null when unread),
 * `focused`, `prompt` ({ at, known, why }) and, for a holder, `heldWork` (null once every held
 * item is confirmed over). `stop` lists checks that failed for the whole run (protect hook,
 * focus, the lineage map or the caller's terminal under --apply); any of them skips every
 * candidate.
 * `only`, when given, is the addresses the user approved: nothing else is acted on.
 */
export function tidyPlan(rows, options = {}) {
  const { lineage = null, away = false, self = null, inUse = null, stop = [] } = options;
  const { staleDays = 3, now = Date.now(), only = null, backend = 'herdr' } = options;
  const { auto = false, autoMax = AUTO_MAX, budget = Infinity, readByName = false } = options;
  // Settle first: what passes is put away, and only a tab settled `settleMs` closes.
  const { settleMs = null, settledLog = new Map() } = options;
  const herdCmd = backend && backend !== 'herdr' ? `herd --backend ${backend}` : 'herd';

  const candidates = rows.filter((r) => r.superseded && isAgent(r) && !isExited(r));
  // Finished sessions the user has read; closed only, never put away.
  const readOnes = away ? [] : rows.filter(isFinishedCurrent);
  const verdicts = new Map();
  const passing = [];

  for (const row of [...candidates, ...readOnes]) {
    const why = row.superseded
      ? (tidyRefusal(row, { stop, now }) ?? (auto ? autoRefusal(row, now) : null))
      : (readRefusal(row, rows, now) ?? tidyRefusal(row, { stop, now }));

    if (why) {
      verdicts.set(row.address, { action: 'skip', why });
    } else if (away && row.settled) {
      verdicts.set(row.address, { action: 'already away', why: null });
    } else if (only && !only.includes(row.address)) {
      verdicts.set(row.address, { action: 'not named', why: null });
    } else if (readByName && !row.superseded) {
      // A bare --apply takes old sessions only; a read one goes by name or under --auto.
      verdicts.set(row.address, { action: 'not named', why: null });
    } else {
      passing.push(row);
    }
  }

  const limits = { auto, max: autoMax, budget };
  const settling = settleMs !== null && !away;
  const { plan, noticed } = settling
    ? settleFirstPlan(rows, passing, verdicts, {
        ...limits,
        settleMs,
        settledLog,
        now,
        self,
        inUse,
      })
    : directPlan(rows, passing, verdicts, { ...limits, away, self, inUse });

  const entryOf = (r) => tidyEntry(r, verdicts.get(r.address));
  const chained = candidates.filter((r) => r.lineage);
  const chains = [...groupBy(chained, (r) => r.lineage.id)].map(([id, members]) => ({
    lineage: id,
    keep: keptOf(rows, id),
    recorded: newestGenerations(lineage).get(id) ?? null,
    predecessors: [...members].sort(newerFirst).map(entryOf),
  }));
  const legacy = candidates.filter((r) => !r.lineage).map(entryOf);
  const read = readOnes.map(entryOf);
  const { idle, leftOut } = idleOf(rows, staleDays, now, herdCmd);

  return {
    mode: settling ? 'settle' : away ? 'away' : 'close',
    auto,
    settleHours: settling ? settleMs / HOUR_MS : null,
    noticed,
    staleDays,
    stopped: stop,
    notActed: notActedOf(only, verdicts),
    chains,
    legacy,
    read,
    exited: exitedOf(rows, now, herdCmd),
    idle,
    idleLeftOut: leftOut,
    steps: plan.steps,
  };
}

// Close what passes, or put it away with `away`: tidy as it was before settle-first.
function directPlan(rows, passing, verdicts, { auto, max, budget, away, self, inUse }) {
  const allowed = auto ? withinRunLimit(passing, Math.min(max, budget), verdicts) : passing;
  const gated = away ? sharedTabsHeld(rows, allowed, verdicts) : allowed;
  const addresses = gated.map((r) => r.address);
  // Away hides a tab too, so a working or needs-you predecessor stays in sight either way.
  const plan = away
    ? awayPlan(rows, addresses, { working: false, self, inUse })
    : closePlan(rows, addresses, { self, inUse, countViews: true });

  setVerdicts(verdicts, verdictsOf(plan, away ? 'away' : 'close'));

  return { plan, noticed: [] };
}

/**
 * Settle first: a passing tab still in the lists is settled; a settled one closes once it has
 * stayed settled, with nothing moving in it, for `settleMs`. A tab herd settled that the user
 * brought back stays until it moves again. A tab first seen settled by hand starts its clock
 * then (`noticed`, for the caller to record).
 */
function settleFirstPlan(rows, passing, verdicts, options) {
  const { auto, max, budget, settleMs, settledLog, now, self, inUse } = options;
  const toSettle = [];
  const toClose = [];
  const noticed = [];

  for (const row of passing) {
    const entry = settleEntryOf(row, settledLog);
    const why = row.settled
      ? settledRefusal(row, entry, { settleMs, now })
      : broughtBackRefusal(row, entry);

    if (row.settled && !entry) {
      noticed.push(row);
    }

    if (why) {
      verdicts.set(row.address, { action: 'skip', why });
    } else if (row.settled) {
      toClose.push(row);
    } else {
      toSettle.push(row);
    }
  }

  const settleNow = auto ? withinRunLimit(toSettle, max, verdicts) : toSettle;
  const closeNow = auto ? withinRunLimit(toClose, Math.min(max, budget), verdicts) : toClose;
  const settleGated = sharedTabsHeld(rows, settleNow, verdicts).map((r) => r.address);
  const settle = awayPlan(rows, settleGated, { working: false, self, inUse });
  const close = closePlan(
    rows,
    closeNow.map((r) => r.address),
    { self, inUse, countViews: true }
  );

  setVerdicts(verdicts, verdictsOf(settle, 'settle'));
  setVerdicts(verdicts, verdictsOf(close, 'close'));

  const plan = {
    steps: [...settle.steps, ...close.steps],
    refused: [...settle.refused, ...close.refused],
  };

  return { plan, noticed: noticed.map(noticedOf) };
}

const HOUR_MS = 60 * 60 * 1000;

// The ledger's newest settle for this tab, when it was the same session's.
function settleEntryOf(row, settledLog) {
  const entry = settledLog.get(row.tabId);

  if (!entry) {
    return null;
  }

  const sameSession = !entry.session || !row.session || entry.session === row.session;

  return sameSession ? entry : null;
}

// A settled tab closes once it has been settled, and quiet, for `settleMs`.
function settledRefusal(row, entry, { settleMs, now }) {
  const hours = `${Math.round((settleMs / HOUR_MS) * 10) / 10}h`;

  if (!entry) {
    return `settled by hand; closes ${hours} from now if nothing moves`;
  }

  const quietSince = Math.max(entry.at, row.at || 0);

  if (now - quietSince < settleMs) {
    const since = ago(quietSince, now);
    const what = row.at > entry.at ? 'moved' : 'settled';

    return `${what} ${since === 'now' ? 'just now' : `${since} ago`}; closes after ${hours} settled`;
  }

  return null;
}

// The user brought back a tab herd settled; it stays in the lists until it moves again.
function broughtBackRefusal(row, entry) {
  if (!entry || !(row.at <= entry.at)) {
    return null;
  }

  return 'brought back after tidy settled it; stays until it moves again';
}

const noticedOf = (row) => ({
  tabId: row.tabId,
  address: row.address,
  session: row.session,
  space: row.space,
  tab: row.tab,
});

function setVerdicts(verdicts, from) {
  for (const [address, verdict] of from) {
    verdicts.set(address, verdict);
  }
}

const ACTS = new Set(['close', 'away', 'settle']);

const DONE = new Set(['closed', 'put away', 'settled']);

/** The most sessions one unattended run closes; the rest wait for the next run. */
export const AUTO_MAX = 8;

// Lineage states whose session has handed over: frozen, or holding work its successor waits on
// (heldRefusal still checks that work ended). `tip` and `pending_ack` haven't handed over yet.
const HANDED_OVER = new Set(['frozen', 'holding']);

/**
 * Why an unattended run (`herd tidy --auto`) leaves a candidate that passed every other check:
 * it closes only predecessors the lineage hook confirms have handed over to a newer generation.
 */
function autoRefusal(row, now) {
  if (!row.lineage) {
    return 'old by name only; unattended runs close only lineage-confirmed predecessors';
  }

  if (!(row.at > 0)) {
    return "can't tell when it last moved";
  }

  if (now - row.at < READ_GRACE_MS) {
    return `replaced, last moved ${ago(row.at, now)} ago; closes 30 minutes after`;
  }

  if (!HANDED_OVER.has(row.lineage.state)) {
    const state = row.lineage.state ?? 'unknown';

    return `lineage state ${state}; unattended runs close only frozen or holding predecessors`;
  }

  return null;
}

// Least recently active first, so the oldest tabs go when a run hits its limit (per run, and
// what is left of the hourly budget).
function withinRunLimit(passing, max, verdicts) {
  const byAge = [...passing].sort((a, b) => a.at - b.at);
  const kept = byAge.slice(0, max);

  for (const row of byAge.slice(max)) {
    verdicts.set(row.address, {
      action: 'skip',
      why: `over this run's limit of ${max}; a later run takes it`,
    });
  }

  return passing.filter((row) => kept.includes(row));
}

/** How long a finished session stays open after the user has seen all of it. */
export const READ_GRACE_MS = 30 * 60 * 1000;

const FINISHED = new Set(['done', 'idle']);

// A finished session that isn't replaced and that the user has read all of. Unread ones are
// ordinary open tabs, not tidy's business.
const isFinishedCurrent = (row) =>
  !row.superseded &&
  isAgent(row) &&
  !isExited(row) &&
  FINISHED.has(row.status) &&
  row.readState?.read === true;

/**
 * Why a finished session the user has read all of stays open: read less than READ_GRACE_MS
 * ago, or it still runs work (`row.readState`, `row.busyWork`, set by tidy.mjs).
 */
function readRefusal(row, rows, now) {
  const state = row.readState;

  if (!Number.isFinite(state.since)) {
    return "can't tell when it was read";
  }

  if (now - state.since < READ_GRACE_MS) {
    const when = ago(state.since, now);
    const read = when === 'now' ? 'read just now' : `read ${when} ago`;

    return `${read}; closes once read 30 minutes`;
  }

  if (row.busyWork === undefined) {
    return "its running work wasn't checked";
  }

  if (row.busyWork) {
    return `still running work (${row.busyWork})`;
  }

  return askedRefusal(row) ?? lineageRefusal(row, rows);
}

// Step one collects only what the user asked for himself: a last prompt sent by another
// session is that session's to collect, and an answer ending on a question waits for him.
function askedRefusal(row) {
  if (row.prompt?.known && row.prompt.at === null) {
    return "can't tell who asked for its last turn (no prompt in the transcript's last 8 MB)";
  }

  if (row.prompt?.from) {
    return `asked by ${row.prompt.from}; its result goes back there`;
  }

  if (row.asks !== false) {
    return row.asks ? 'its last answer asks a question' : "its last answer wasn't read";
  }

  return null;
}

// Closing the newest generation while older ones are open would leave them looking current.
function lineageRefusal(row, rows) {
  const id = row.lineage?.id;
  const older = id ? rows.filter((r) => r.lineage?.id === id && r.address !== row.address) : [];

  return older.length
    ? `older generations still open: ${older.map((r) => r.address).join(', ')}`
    : null;
}

/** A prompt this recent means the user may still be reading or typing there. */
export const RECENT_PROMPT_MS = 15 * 60 * 1000;

// Each named address tidy won't act on, and why: its skip, or that it isn't an old session.
function notActedOf(only, verdicts) {
  const missed = (only ?? []).filter((address) => !ACTS.has(verdicts.get(address)?.action));

  return missed.map((address) => {
    const verdict = verdicts.get(address);
    const why = verdict?.why ?? verdict?.action ?? 'not an old session tidy would act on';

    return { address, why };
  });
}

// What a candidate's own facts say before the close gate sees it, or null to let it through.
function tidyRefusal(row, { stop, now }) {
  if (stop.length) {
    return stop.join('; ');
  }

  if (row.unmatched) {
    return row.unmatched;
  }

  const front = foregroundRefusal(row);

  if (front) {
    return front;
  }

  if (row.pinned === true) {
    return 'pinned in Herdr.app';
  }

  if (row.pinned !== false) {
    return "can't read whether it's pinned";
  }

  if (row.focused) {
    return 'on screen in Herdr.app now';
  }

  if (!STATUS_ORDER.includes(row.status)) {
    return `status ${row.status ?? 'unknown'}; can't tell what it's doing`;
  }

  const prompted = promptRefusal(row.prompt, now);

  if (prompted) {
    return prompted;
  }

  return heldRefusal(row);
}

// Herdr.app keeps an agent's label after it quits, and an old cache can still tie the terminal
// to its transcript; only hc seeing that agent in front proves it is the one being closed.
function foregroundRefusal(row) {
  if (row.foreground === row.app) {
    return null;
  }

  return `hc sees ${row.foreground ?? 'nothing it can name'} in front, not ${row.app}`;
}

function promptRefusal(prompt, now) {
  if (!prompt) {
    return "its recent prompts weren't read";
  }

  if (!prompt.known) {
    return `can't tell whether the user used it lately (${prompt.why})`;
  }

  if (prompt.at && now - prompt.at < RECENT_PROMPT_MS) {
    const when = ago(prompt.at, now);

    return `user prompted it ${when === 'now' ? 'just now' : `${when} ago`}`;
  }

  return null;
}

// A holder's background job dies with it and its successor's watcher reads LOST.
function heldRefusal(row) {
  if (!row.holding || row.heldWork === null) {
    return null;
  }

  if (row.heldWork === undefined) {
    return "its held work wasn't checked";
  }

  return `still holding live work (${row.heldWork}); close it once that ends`;
}

/**
 * Why the lineage hook still counts a holder's work as running, or null when every item its
 * `.holding` record lists has ended. `session` is `status --session <sid> --json`'s `session`;
 * `seen` says the lineage hook found the transcript it reads endings from. Fails closed.
 */
export function openHeldItems(session, seen) {
  const items = session?.holding?.items;
  const running = session?.in_flight;

  if (!Array.isArray(items) || !items.length) {
    return 'no holding record lists what it holds';
  }

  if (!seen) {
    return "the lineage hook can't find its transcript to see the held work end";
  }

  if (!Array.isArray(running)) {
    return "the lineage hook's in-flight list unreadable";
  }

  const open = items.filter((item) => running.some((r) => sameItem(item, r)));

  return open.length ? `held: ${open.map(heldLabel).join(', ')}` : null;
}

// A resumed workflow keeps its run id under a new task id.
const sameItem = (a, b) => a.id === b.id || Boolean(a.run_id && a.run_id === b.run_id);

const heldLabel = (item) => `${item.kind} ${item.name || item.id}`;

// Putting a tab away hides every pane in it, view panes too, so a tab goes only when all of its
// terminals pass.
function sharedTabsHeld(rows, passing, verdicts) {
  const ok = new Set(passing.map((r) => r.address));

  return passing.filter((row) => {
    const others = rows.filter((o) => o.tabId === row.tabId && !ok.has(o.address));
    const staying = [...others.map((o) => o.address), ...(row.views ?? [])];

    if (!staying.length) {
      return true;
    }

    const names = staying.join(', ');

    verdicts.set(row.address, { action: 'skip', why: `shares its tab with ${names}, which stays` });

    return false;
  });
}

const newerFirst = (a, b) => b.lineage.generation - a.lineage.generation;

/**
 * Why a planned candidate must not be acted on now, read again just before its step runs, or
 * null. `before` and `after` are its row at plan time and now; `rowsBefore` and `rowsAfter` the
 * whole window then and now; `focus` and `prompt` as read now. Any change counts: the plan
 * the user reviewed no longer describes the tab.
 */
export function recheckRefusal(before, after, context) {
  const { rowsBefore, rowsAfter, focus, prompt, now } = context;

  if (!after) {
    return 'gone from the window';
  }

  if (!focus.ok) {
    return `can't tell which tab is on screen (${focus.why})`;
  }

  if (after.tabId !== before.tabId) {
    return 'moved to another tab';
  }

  if (panesOf(rowsAfter, after) !== panesOf(rowsBefore, before)) {
    return "its tab's panes changed";
  }

  if (after.status !== before.status) {
    return `now ${STATUS_WORD[after.status] ?? after.status ?? 'of unknown status'}`;
  }

  if (after.foreground !== before.foreground || after.session !== before.session) {
    return 'runs something else now';
  }

  if (after.tabId === focus.tab) {
    return 'on screen in Herdr.app now';
  }

  if (before.settled && !after.settled) {
    return 'brought back since the plan';
  }

  return promptRefusal(prompt, now);
}

// Every pane in a row's tab, view panes included, as one comparable string.
function panesOf(rows, row) {
  const terminals = rows.filter((r) => r.tabId === row.tabId).map((r) => r.address);

  return [...terminals, ...(row.views ?? [])].sort().join(' ');
}

// Each address's verdict from a close or put-away plan.
function verdictsOf(plan, action) {
  const verdicts = new Map();

  for (const s of plan.steps) {
    for (const address of s.addresses) {
      verdicts.set(address, { action, why: null });
    }
  }

  for (const r of plan.refused) {
    verdicts.set(r.address, { action: 'skip', why: r.why });
  }

  return verdicts;
}

function tidyEntry(row, verdict) {
  return {
    address: row.address,
    space: row.space,
    tab: row.tab,
    status: row.status,
    generation: row.lineage?.generation ?? null,
    state: row.lineage?.state ?? null,
    action: verdict.action,
    why: verdict.why,
    outcome: null,
  };
}

// The lineage's newest session on screen; a chain only exists while one of its rows is open.
function keptOf(rows, id) {
  const row = rows.find((r) => r.lineage?.id === id && r.lineage.generation === r.lineage.newest);

  return {
    address: row.address,
    generation: row.lineage.generation,
    space: row.space,
    tab: row.tab,
    status: row.status,
  };
}

// What hc reports in front once an agent quits: the shell it was started from.
const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'login']);

/** An agent tab whose agent has quit: Herdr.app keeps its label, hc sees a bare shell. */
export const isExited = (row) => isAgent(row) && SHELLS.has(row.foreground?.replace(/^-/, ''));

// Exited agents, for the user to close or restart. A pinned one is his to keep, so it isn't listed.
function exitedOf(rows, now, herdCmd = 'herd') {
  const exited = rows.filter((r) => isExited(r) && r.pinned !== true);

  return exited.map((r) => ({
    address: r.address,
    space: r.space,
    tab: r.tab,
    app: r.app,
    at: r.at,
    age: ago(r.at, now),
    command: `${herdCmd} close ${r.address}`,
  }));
}

// Agent sessions that aren't old, busy, exited or pinned and haven't moved in `days`. A session
// with no age on record can't be judged, so it is counted out rather than guessed at.
function idleOf(rows, days, now, herdCmd = 'herd') {
  const eligible = rows.filter(
    (r) => isAgent(r) && !r.superseded && !LIVE.has(r.status) && !isExited(r) && r.pinned !== true
  );
  const aged = eligible.filter((r) => r.at > 0);
  const stale = aged.filter((r) => now - r.at >= days * DAY_MS).sort((a, b) => a.at - b.at);

  const idle = stale.map((r) => ({
    address: r.address,
    space: r.space,
    tab: r.tab,
    status: r.status,
    at: r.at,
    age: ago(r.at, now),
    command: `${herdCmd} close ${r.address}`,
  }));

  return { idle, leftOut: eligible.length - aged.length };
}

/**
 * The report with what applying it did: `results[i]` is `{ error, changed }` for
 * `report.steps[i]`, and every entry that step carried reads closed, put away, failed, or not
 * done because the re-check before it found something changed.
 */
export function withOutcomes(report, results) {
  const byAddress = new Map();
  const doneOf = new Map();

  report.steps.forEach((s, i) => {
    const settled = report.mode === 'away' ? 'put away' : 'settled';
    const word = s.command === 'tab.settle' ? settled : 'closed';

    for (const address of s.addresses) {
      byAddress.set(address, results[i]);
      doneOf.set(address, word);
    }
  });

  const settle = (e) => {
    const result = byAddress.get(e.address);

    if (!result) {
      return e;
    }

    if (result.changed) {
      return { ...e, outcome: `not done, changed since the plan: ${result.changed}` };
    }

    return { ...e, outcome: result.error ? `failed: ${result.error}` : doneOf.get(e.address) };
  };

  return {
    ...report,
    chains: report.chains.map((c) => ({ ...c, predecessors: c.predecessors.map(settle) })),
    legacy: report.legacy.map(settle),
    read: report.read.map(settle),
  };
}

/** Counts for the summary line and `--json`. */
export function tidyCounts(report) {
  const entries = [
    ...report.chains.flatMap((c) => c.predecessors),
    ...report.legacy,
    ...report.read,
  ];
  const count = (test) => entries.filter(test).length;

  return {
    chains: report.chains.length,
    legacy: report.legacy.length,
    read: report.read.length,
    planned: count((e) => ACTS.has(e.action)),
    skipped: count((e) => e.action === 'skip'),
    alreadyAway: count((e) => e.action === 'already away'),
    notNamed: count((e) => e.action === 'not named'),
    done: count((e) => DONE.has(e.outcome)),
    settled: count((e) => e.outcome === 'settled'),
    toSettle: count((e) => e.action === 'settle'),
    failed: count((e) => e.outcome?.startsWith('failed') ?? false),
    changed: count((e) => e.outcome?.startsWith('not done') ?? false),
    exited: report.exited.length,
    idle: report.idle.length,
    idleLeftOut: report.idleLeftOut,
  };
}

/**
 * `herd tidy` for reading: why nothing acts (if so), chains, legacy tabs, exited agents, the idle
 * list, then one summary line.
 */
export function tidyLines(report, { applied = false, now = Date.now(), backend = 'herdr' } = {}) {
  const lines = report.stopped.map((why) => `stopped: ${why}; nothing is closed or put away`);

  lines.push(...(report.warnings ?? []).map((why) => `warning: ${why}`));

  for (const chain of report.chains) {
    lines.push(chainLine(chain));
    lines.push(keptLine(chain.keep));
    lines.push(...chain.predecessors.map(entryLine));
  }

  if (report.legacy.length) {
    lines.push('old→ / hold→ tabs, old by name only (no confirmed lineage record)');
    lines.push(...report.legacy.map(entryLine));
  }

  if (!report.chains.length && !report.legacy.length) {
    lines.push('no old sessions to tidy');
  }

  if (report.read.length) {
    lines.push(readHeader(report));
    lines.push(...report.read.map(entryLine));
  }

  if (report.notActed.length) {
    lines.push('named but not acted on');
    lines.push(...report.notActed.map((n) => `  ${n.address}: ${n.why}`));
  }

  if (report.exited.length) {
    lines.push('agent exited, your call (the agent quit; its tab is a bare shell)');
    lines.push(...report.exited.map((x) => exitedLine(x, now)));
  }

  lines.push(`idle, your call (no activity in ${report.staleDays}+ days)`);
  lines.push(...report.idle.map((i) => idleLine(i, now)));

  if (!report.idle.length) {
    lines.push('  none');
  }

  if (report.idleLeftOut) {
    lines.push(`  ${report.idleLeftOut} left out: no activity age on record`);
  }

  const skips = skipGroups(report);

  if (skips) {
    lines.push(skips);
  }

  lines.push(summaryLine(report, applied, backend));

  return lines;
}

function readHeader(report) {
  if (report.mode !== 'settle') {
    return 'finished, closes once you have seen all of it for 30 minutes';
  }

  const hours = `${report.settleHours}h`;

  return `finished, settles once you have seen all of it for 30 minutes, closes ${hours} later`;
}

// Skip reasons with their details folded away, so like skips count together.
const SKIP_SHAPES = [
  [/\(([a-z ]+?)(:[^)]*)?\)/g, '($1)'],
  [/^read .* ago; closes once read 30 minutes$/, 'read under 30 minutes ago'],
  [/^user prompted it .*/, 'user prompted it in the last 15 minutes'],
  [/^replaced, last moved .*/, 'replaced, moved in the last 30 minutes'],
  [/^asked by .*/, 'asked by another session'],
  [/^older generations still open: .*/, 'older generations still open'],
  [/^over this run's limit of .*/, "over this run's limit"],
  [/^(settled|moved) .* ago; closes after (.*) settled$/, 'settled, closes after $2'],
  [/^settled just now; closes after (.*) settled$/, 'settled, closes after $1'],
  [/^moved just now; closes after (.*) settled$/, 'settled, closes after $1'],
  [/^settled by hand; closes .*/, 'settled by hand, clock started'],
];

/** "skips: 33 still running work (processes), 9 read under 30 minutes ago", or null. */
export function skipGroups(report) {
  const entries = [
    ...report.chains.flatMap((c) => c.predecessors),
    ...report.legacy,
    ...report.read,
  ];
  const counts = new Map();

  for (const e of entries.filter((x) => x.action === 'skip' && x.why)) {
    const shape = SKIP_SHAPES.reduce((why, [from, to]) => why.replace(from, to), e.why);

    counts.set(shape, (counts.get(shape) ?? 0) + 1);
  }

  const groups = [...counts].sort((a, b) => b[1] - a[1]).map(([why, n]) => `${n} ${why}`);

  return groups.length ? `skips: ${groups.join('; ')}` : null;
}

// Says so when the map's newest generation isn't on screen and an older one is kept instead.
function chainLine(chain) {
  const head = `chain ${chain.lineage.slice(0, 8)} · newest gen ${chain.keep.generation}`;

  if (chain.recorded > chain.keep.generation) {
    return `${head} open (gen ${chain.recorded} not in the window)`;
  }

  return head;
}

function keptLine(keep) {
  const facts = [`gen ${keep.generation}`, STATUS_WORD[keep.status]].filter(Boolean).join(' · ');

  return `  ${keep.address}  ${placeOf(keep)}  ${facts}  ->  keep`;
}

function entryLine(e) {
  const gen = e.generation ? `gen ${e.generation}` : null;
  const facts = [gen, STATUS_WORD[e.status] ?? e.status, e.state].filter(Boolean).join(' · ');

  return `  ${e.address}  ${placeOf(e)}  ${facts}  ->  ${oneLine(verdictWords(e))}`;
}

function verdictWords(e) {
  if (e.action === 'skip') {
    return `skip: ${e.why}`;
  }

  if (e.action === 'already away') {
    return 'already put away';
  }

  if (e.action === 'not named') {
    return `${e.action}, left`;
  }

  return e.outcome ?? e.action;
}

function exitedLine(x, now) {
  const facts = [x.app, ago(x.at, now)].filter(Boolean).join(' · ');

  return `  ${x.address}  ${placeOf(x)}  ${facts}  ->  ${x.command}`;
}

function idleLine(i, now) {
  const facts = [STATUS_WORD[i.status] ?? i.status, ago(i.at, now)].filter(Boolean).join(' · ');

  return `  ${i.address}  ${placeOf(i)}  ${facts}  ->  ${i.command}`;
}

function summaryLine(report, applied, backend = 'herdr') {
  const c = tidyCounts(report);
  const left = c.idleLeftOut ? `, ${c.idleLeftOut} left out` : '';
  const tail = `${c.idle} idle and ${c.exited} exited for your call${left}`;
  const finished = c.read ? `, ${c.read} finished and read` : '';
  const scope = `${c.chains} chain${c.chains === 1 ? '' : 's'}, ${c.legacy} legacy${finished}`;
  const already = c.alreadyAway ? `, ${c.alreadyAway} already away` : '';
  const unnamed = c.notNamed ? `, ${c.notNamed} not named` : '';

  if (applied) {
    const changed = c.changed ? `, changed ${c.changed}` : '';
    const rest = `${changed}, skipped ${c.skipped}${already}${unnamed}`;
    const did = `${appliedCounts(report.mode, c)}, failed ${c.failed}${rest}`;
    const who = report.auto ? 'tidy --auto' : 'tidy';

    return `${who}: ${did} (${scope}); ${tail}.`;
  }

  const herdCmd = backend && backend !== 'herdr' ? `herd --backend ${backend}` : 'herd';

  if (report.mode === 'settle') {
    const counted = `${c.toSettle} to settle, ${c.planned - c.toSettle} to close`;
    const run = `${herdCmd} tidy --auto --settle-hours ${report.settleHours}`;
    const next = c.planned ? ` ${run} carries it out.` : '';

    return `tidy plan: ${counted}, ${c.skipped} skipped${unnamed} (${scope}); ${tail}.${next}`;
  }

  const verb = report.mode === 'away' ? 'to put away' : 'to close';
  const run = report.mode === 'away' ? `${herdCmd} tidy --apply --away` : `${herdCmd} tidy --apply`;
  // The exact addresses, so applying acts on this plan and nothing that turned up since.
  const planned = report.steps.flatMap((s) => s.addresses).join(' ');
  let next = '';

  if (c.planned) {
    next =
      backend === 'rex' ? ' Rex supports preview only.' : ` Run ${run} ${planned} to carry it out.`;
  }

  const counted = `${c.planned} ${verb}, ${c.skipped} skipped${already}${unnamed}`;

  return `tidy plan: ${counted} (${scope}); ${tail}.${next}`;
}

// "closed 3", "put away 2", or "settled 2, closed 1".
function appliedCounts(mode, c) {
  if (mode === 'settle') {
    return `settled ${c.settled}, closed ${c.done - c.settled}`;
  }

  return `${mode === 'away' ? 'put away' : 'closed'} ${c.done}`;
}

/**
 * The last thing the user asked and the last thing the agent said, from
 * decoded transcript rows `[{ role, text }]` in file order.
 */
export function lastWords(rows) {
  const last = (role) => [...rows].reverse().find((r) => r.role === role && r.text.trim());

  return {
    asked: last('human')?.text ?? null,
    said: last('assistant')?.text ?? null,
  };
}

/** Clips `text` to `n` characters on a word boundary for speaking. */
export function clipped(text, n) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();

  if (flat.length <= n) {
    return flat;
  }

  const cut = flat.slice(0, n);
  const space = cut.lastIndexOf(' ');

  return `${space > n * 0.6 ? cut.slice(0, space) : cut}…`;
}
