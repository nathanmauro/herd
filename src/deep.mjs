// What a Claude session's Workflow runs and background agents are doing. The main transcript only
// says a workflow started; the work lives next to it, in the session's own folder:
//
//   <session>/workflows/scripts/<name>-<runId>.js   the script; its `meta` names the phases
//   <session>/workflows/<runId>.json                written when a run ends (status, duration)
//   <session>/subagents/workflows/<runId>/journal.jsonl     agent started / result, in order
//   <session>/subagents/workflows/<runId>/agent-<id>.jsonl  each agent's own transcript
//   <session>/subagents/agent-<id>.{meta.json,jsonl}        plain background agents
import { oneLine } from './print.mjs';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readTail } from './transcripts/transcript.mjs';
import { ago, clipped } from './fleet.mjs';

// Enough of an agent transcript's end to hold its last assistant turn.
const AGENT_TAIL_BYTES = 256 * 1024;

// A run with no end record and no file touched this long is shown as gone quiet, not running.
const QUIET_MS = 15 * 60 * 1000;

const EARLIER_RUNS = 3;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function listDir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function jsonLines(path) {
  let text;

  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }

  const rows = [];

  for (const line of text.split('\n')) {
    try {
      rows.push(JSON.parse(line));
    } catch {
      // a half-written last line or a blank one
    }
  }

  return rows;
}

// The `export const meta = {...}` block's name, description and phase titles, read as text so a
// script is never executed to describe it.
export function scriptMeta(source) {
  const block = /export\s+const\s+meta\s*=\s*\{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
  const quoted = (key) => new RegExp(`${key}:\\s*(['"\`])((?:(?!\\1).)*)\\1`).exec(block)?.[2];
  const phaseBlock = /phases:\s*\[([\s\S]*?)\]/.exec(block)?.[1] ?? '';
  const phases = [...phaseBlock.matchAll(/title:\s*(['"`])((?:(?!\1).)*)\1/g)].map((m) => m[2]);

  return { name: quoted('name') ?? '', description: quoted('description') ?? '', phases };
}

function firstLine(text) {
  return (
    String(text ?? '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  );
}

function toolLine(use) {
  const input = use.input ?? {};
  const what =
    input.description ??
    input.command ??
    input.file_path ??
    input.pattern ??
    input.query ??
    input.url ??
    input.prompt ??
    '';

  return `${use.name}: ${firstLine(what)}`;
}

// An agent transcript's newest assistant text or tool call, as one line.
export function lastActivity(rows) {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const message = rows[i]?.message;

    if (rows[i]?.type !== 'assistant' || !Array.isArray(message?.content)) {
      continue;
    }

    for (let j = message.content.length - 1; j >= 0; j -= 1) {
      const part = message.content[j];

      if (part.type === 'tool_use') {
        return toolLine(part);
      }

      if (part.type === 'text' && part.text.trim()) {
        return firstLine(part.text);
      }
    }
  }

  return '';
}

function agentTail(path) {
  try {
    const size = statSync(path).size;
    const { text } = readTail(path, Math.max(0, size - AGENT_TAIL_BYTES), size);

    return text
      .split('\n')
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// A finished agent's result in one line. Structured results (verdicts, build reports) read as
// their summary, or as their top-level fields with lists counted.
export function resultLine(result) {
  let value;

  try {
    value = JSON.parse(result);
  } catch {
    return firstLine(result);
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return firstLine(result);
  }

  if (typeof value.summary === 'string') {
    return firstLine(value.summary);
  }

  const field = ([key, v]) => {
    if (Array.isArray(v)) {
      return `${key} ${v.length}`;
    }

    return typeof v === 'object' && v ? `${key} {…}` : `${key} ${firstLine(String(v))}`;
  };

  return Object.entries(value).map(field).join(', ');
}

// One run's agents from its journal: the last start and end per agent, newest activity first.
export function agentsOfJournal(journal, dir) {
  const byId = new Map();

  for (const row of journal) {
    if (!row.agentId) {
      continue;
    }

    const agent = byId.get(row.agentId) ?? { id: row.agentId, label: '', phase: '', result: '' };

    if (row.type === 'started') {
      agent.label = row.label ?? agent.label;
      agent.phase = row.phase ?? agent.phase;
      agent.state = 'running';
    } else {
      agent.state = row.type === 'result' ? 'done' : row.type;
      agent.result = typeof row.result === 'string' ? row.result : JSON.stringify(row.result ?? '');
    }

    byId.set(row.agentId, agent);
  }

  for (const agent of byId.values()) {
    const path = join(dir, `agent-${agent.id}.jsonl`);

    agent.lastAt = mtimeOf(path);
    agent.line =
      agent.state === 'running' ? lastActivity(agentTail(path)) : resultLine(agent.result);
  }

  return [...byId.values()].sort((a, b) => b.lastAt - a.lastAt);
}

function runOf(sessionDir, runId) {
  const dir = join(sessionDir, 'subagents', 'workflows', runId);
  const scripts = join(sessionDir, 'workflows', 'scripts');
  const script = listDir(scripts).find((f) => f.endsWith(`-${runId}.js`));
  const source = script ? readFileSync(join(scripts, script), 'utf8') : '';
  const meta = scriptMeta(source);
  const end = readJson(join(sessionDir, 'workflows', `${runId}.json`));
  const journalPath = join(dir, 'journal.jsonl');
  const agents = agentsOfJournal(jsonLines(journalPath), dir);
  const touched = [mtimeOf(journalPath), ...agents.map((a) => a.lastAt)];
  const startedAt =
    end?.startTime ?? statSync(existsSync(journalPath) ? journalPath : dir).birthtimeMs;

  return {
    runId,
    name: end?.workflowName ?? meta.name ?? (script ? basename(script, `-${runId}.js`) : runId),
    description: end?.summary ?? meta.description,
    phases: meta.phases.length ? meta.phases : (end?.phases ?? []).map((p) => p.title),
    status: end?.status ?? null,
    durationMs: end?.durationMs ?? null,
    agentCount: end?.agentCount ?? agents.length,
    startedAt,
    lastAt: Math.max(...touched, end ? Date.parse(end.timestamp) || 0 : 0),
    agents,
  };
}

// A background agent that never marked itself finished but stopped writing went with its session.
function agentState(meta, lastAt) {
  if (meta.finished) {
    return 'done';
  }

  return Date.now() - lastAt < QUIET_MS ? 'running' : 'stopped';
}

// Plain background agents (the Agent tool), the ones a workflow didn't start.
function backgroundAgentsOf(sessionDir) {
  const dir = join(sessionDir, 'subagents');

  return listDir(dir)
    .filter((f) => /^agent-.*\.meta\.json$/.test(f))
    .map((f) => {
      const meta = readJson(join(dir, f)) ?? {};
      const path = join(dir, f.replace(/\.meta\.json$/, '.jsonl'));
      const rows = agentTail(path);

      return {
        id: f.slice('agent-'.length, -'.meta.json'.length),
        label: meta.description ?? '',
        type: meta.agentType ?? '',
        state: agentState(meta, mtimeOf(path)),
        lastAt: mtimeOf(path),
        line: lastActivity(rows),
      };
    })
    .sort((a, b) => b.lastAt - a.lastAt);
}

// Every workflow run and background agent a session's transcript has beside it, newest first.
export function deepOf(transcriptPath) {
  const sessionDir = transcriptPath.replace(/\.jsonl$/, '');
  const runIds = listDir(join(sessionDir, 'subagents', 'workflows')).filter((d) =>
    d.startsWith('wf_')
  );
  const runs = runIds.map((id) => runOf(sessionDir, id)).sort((a, b) => b.lastAt - a.lastAt);

  return { runs, agents: backgroundAgentsOf(sessionDir) };
}

export const isLive = (run, now) => !run.status && now - run.lastAt < QUIET_MS;

function phaseOf(run) {
  const newest = run.agents.find((a) => a.state === 'running') ?? run.agents[0];
  const index = newest ? run.phases.indexOf(newest.phase) : -1;

  if (index >= 0) {
    return `phase ${index + 1} of ${run.phases.length}, ${newest.phase}`;
  }

  return newest?.phase ? `phase ${newest.phase}` : 'starting';
}

function phaseList(run) {
  return run.phases
    .map((title) => {
      const inPhase = run.agents.filter((a) => a.phase === title);

      if (!inPhase.length) {
        return title;
      }

      const running = inPhase.some((a) => a.state === 'running');

      return `${title} (${running ? 'running' : 'done'})`;
    })
    .join(', ');
}

function agoWords(ms, now) {
  const when = ago(ms, now);

  return when === 'now' ? 'just now' : `${when} ago`;
}

function agentLine(agent, now, width) {
  const age = agoWords(agent.lastAt, now).replace('just now', 'now');
  const verb = agent.state === 'running' ? 'doing' : 'said';
  const where = agent.phase ? ` · ${agent.phase}` : '';

  return `  ${oneLine(agent.label || agent.id)}${where} · ${agent.state} · ${age} · ${verb}: ${clipped(agent.line, width)}`;
}

function counts(agents) {
  const running = agents.filter((a) => a.state === 'running').length;
  const done = agents.filter((a) => a.state === 'done').length;
  const other = agents.length - running - done;

  return [`${running} running`, `${done} done`, ...(other ? [`${other} other`] : [])].join(', ');
}

function minutes(ms) {
  return `${Math.max(1, Math.round(ms / 60000))}m`;
}

function runLines(run, now, width) {
  const live = isLive(run, now);
  const state = run.status ?? (live ? 'running' : `quiet ${ago(run.lastAt, now)}`);
  const head = `${state}: ${oneLine(run.name)} · ${phaseOf(run)} · ${counts(run.agents)} · started ${agoWords(run.startedAt, now)}`;
  const lines = [head];

  if (run.description) {
    lines.push(`  ${clipped(run.description, width)}`);
  }

  if (run.phases.length) {
    lines.push(`  phases: ${phaseList(run)}`);
  }

  return [...lines, ...run.agents.map((a) => agentLine(a, now, width))];
}

function earlierLine(run, now) {
  const took = run.durationMs ? `, took ${minutes(run.durationMs)}` : '';
  const state = run.status ?? `quiet ${ago(run.lastAt, now)}`;

  return `  ${oneLine(run.name)} · ${state} ${agoWords(run.lastAt, now)} · ${run.agentCount} agents${took}`;
}

// The read-aloud view: live runs in full, the last few finished ones in a line each, then any
// background agents.
export function deepLines({ runs, agents }, now, { long = false } = {}) {
  const width = long ? 600 : 160;
  const live = runs.filter((r) => isLive(r, now));
  const earlier = runs.filter((r) => !isLive(r, now));
  const lines = [];

  for (const run of live) {
    lines.push(...runLines(run, now, width));
  }

  if (!live.length && earlier.length) {
    lines.push('no workflow running');
  }

  if (earlier.length) {
    const shown = long ? earlier : earlier.slice(0, EARLIER_RUNS);

    lines.push(`earlier workflows (${earlier.length}):`, ...shown.map((r) => earlierLine(r, now)));
  }

  if (agents.length) {
    const shown = long
      ? agents
      : agents.filter((a) => a.state === 'running' || now - a.lastAt < QUIET_MS);

    if (shown.length) {
      lines.push(
        `background agents (${counts(agents)}):`,
        ...shown.map((a) => agentLine(a, now, width))
      );
    }
  }

  return lines.length ? lines : ['no workflows or background agents in this session'];
}

// One line for `herd last`: the live run, so a session that only says "it's running" isn't blank.
export function deepSummary({ runs, agents }, now) {
  const live = runs.filter((r) => isLive(r, now));
  const lines = live.map(
    (r) => `workflow: ${oneLine(r.name)} · ${phaseOf(r)} · ${counts(r.agents)}`
  );
  const running = agents.filter((a) => a.state === 'running');

  if (running.length) {
    lines.push(`background agents: ${running.map((a) => oneLine(a.label || a.id)).join(', ')}`);
  }

  return lines;
}
