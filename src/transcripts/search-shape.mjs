// Parse local agent transcripts without reading files or launching processes.
const CODEX_PREFIX = '{"timestamp":"';
const CLAUDE_MESSAGE_PREFIX = '{"parentUuid"';
const CLAUDE_TYPE_PREFIX = /^\{"type":\s*"([a-z-]+)"/;
const ANTIGRAVITY_PREFIX = '{"step_index":';

// Keys of a tool_use input worth searching, in the order the one shown is picked.
const INPUT_KEYS = [
  'command',
  'CommandLine',
  'file_path',
  'Path',
  'TargetFile',
  'content',
  'Content',
  'Replacement',
  'new_string',
  'query',
  'Query',
  'Prompt',
];

// A last-prompt row repeats the human row's text, so it is not a title.
const TITLE_TYPES = new Set(['ai-title', 'custom-title', 'agent-name']);
const TITLE_FIELDS = {
  'ai-title': 'aiTitle',
  'custom-title': 'customTitle',
  'agent-name': 'agentName',
};

// Claude Code files harness text as user rows without isMeta: a background task's report, a
// slash command's name and message, a local command's output, a system reminder, an IDE
// context block and the "[Request interrupted…]" marker. A <pasted_content> is the person's.
const CLAUDE_INJECTED =
  /^\s*(?:<(?:task-notification|command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|ide_[a-z_]+)\b|\[Request interrupted)/;

// Codex injects user messages that are not the person speaking: the AGENTS.md text, every
// tag-wrapped harness message (<external_codex_…>, <environment_context>, <realtime_delegation>,
// <heartbeat>, <turn_aborted>…), the "# Applications mentioned by the user" app context and the
// guardian's "The following is the Codex agent history". An `<hc from=…>` envelope is a real
// message from another session, so it stays.
const CODEX_INJECTED =
  /^\s*(?:<(?!hc from=)|# AGENTS\.md instructions|# Applications mentioned by the user|The following is the Codex agent history)/;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

// `/re/` is a regex, anything else a literal; an uppercase letter asks for case to matter.
export function parseQuery(text) {
  const raw = String(text ?? '');
  const slashed = /^\/(.{2,})\/$/s.exec(raw);
  const pattern = slashed ? slashed[1] : raw;

  return {
    pattern,
    regex: Boolean(slashed),
    caseSensitive: /\p{Lu}/u.test(pattern),
    tooShort: pattern.length < 2,
  };
}

// Only the first non-empty match contributes to a terminal excerpt.
export function matcherOf({ pattern, regex, caseSensitive }) {
  if (regex) {
    const re = new RegExp(pattern, caseSensitive ? 'g' : 'gi');

    return (line) => {
      for (const match of line.matchAll(re)) {
        if (match[0].length) {
          return match.index;
        }
      }

      return -1;
    };
  }

  const needle = caseSensitive ? pattern : pattern.toLowerCase();

  return (line) => (caseSensitive ? line : line.toLowerCase()).indexOf(needle);
}

// Which program wrote a transcript line and what the line is, from its first few hundred
// bytes only, so an oversized line (a base64 image) never has to be decoded to be classified.
export function classify(lineText) {
  const head = lineText.slice(0, 400);

  if (head.startsWith(CLAUDE_MESSAGE_PREFIX)) {
    return { program: 'claude', role: claudeRole(head) };
  }

  const typed = CLAUDE_TYPE_PREFIX.exec(head);

  if (typed) {
    return { program: 'claude', role: TITLE_TYPES.has(typed[1]) ? 'title' : null };
  }

  if (head.startsWith(CODEX_PREFIX)) {
    return { program: 'codex', role: codexRole(head) };
  }

  if (head.startsWith(ANTIGRAVITY_PREFIX)) {
    return { program: 'antigravity', role: antigravityRole(head, lineText) };
  }

  return { program: null, role: null };
}

function antigravityRole(head, lineText) {
  if (head.includes('"type":"USER_INPUT"')) {
    return 'human';
  }

  if (head.includes('"type":"PLANNER_RESPONSE"')) {
    if (lineText.includes('"content":"')) {
      return 'assistant';
    }

    return lineText.includes('"tool_calls":[') ? 'tool_use' : null;
  }

  if (head.includes('"type":"GENERIC"')) {
    return 'tool_result';
  }

  return null;
}

function claudeRole(head) {
  if (head.includes('"attachment":{')) {
    return null;
  }

  const first = head.slice(0, 160);

  if (first.includes('"type":"user"')) {
    const body = head.slice(0, 320);

    if (body.includes('"type":"tool_result"') || body.includes('"tool_use_id":"')) {
      return 'tool_result';
    }

    if (body.includes('"content":"') || body.includes('"content":[{"type":"text"')) {
      return 'human';
    }

    return null;
  }

  const assistant = head.indexOf('"role":"assistant","content":[{');

  if (assistant >= 0 && assistant < 320) {
    const block = head.slice(assistant + 31, assistant + 60);

    if (block.startsWith('"type":"text"')) {
      return 'assistant';
    }

    if (block.startsWith('"type":"tool_use"')) {
      return 'tool_use';
    }

    return null;
  }

  if (first.includes('"type":"system"') && head.includes('"subtype":"away_summary"')) {
    return 'assistant';
  }

  return null;
}

function codexRole(head) {
  const kind = head.slice(0, 120);

  if (kind.includes('"type":"response_item"')) {
    if (!head.includes('"payload":{"type":"message"')) {
      return null;
    }

    if (head.includes('"role":"user"')) {
      return 'human';
    }

    return head.includes('"role":"assistant"') ? 'assistant' : null;
  }

  if (kind.includes('"type":"event_msg"')) {
    if (!head.includes('"type":"item_completed"')) {
      return null;
    }

    const tool =
      head.includes('"item":{"type":"CommandExecution"') ||
      head.includes('"item":{"type":"McpToolCall"');

    return tool ? 'tool_use' : null;
  }

  if (kind.includes('"type":"realtime_item"') && head.includes('"type":"transcript_segment"')) {
    if (head.includes('"role":"user"')) {
      return 'human';
    }

    return head.includes('"role":"assistant"') ? 'assistant' : null;
  }

  return null;
}

// True for a decoded row that classify() let through but the full row rules out: meta and
// compaction rows, a subagent's rows when reading a main transcript, system rows other than
// the away summary. In a subagent file every row is a sidechain, so those flags are allowed.
export function skipRow(row, { subagent = false } = {}) {
  if (!row || typeof row !== 'object') {
    return true;
  }

  if (row.isMeta === true || row.isCompactSummary === true) {
    return true;
  }

  if (!subagent && (row.isSidechain === true || row.agentId)) {
    return true;
  }

  if (row.attachment) {
    return true;
  }

  if (row.type === 'system') {
    return row.subtype !== 'away_summary';
  }

  return false;
}

function blocksOf(content) {
  if (Array.isArray(content)) {
    return content;
  }

  return typeof content === 'string' ? [{ type: 'text', text: content }] : [];
}

function textBlocks(blocks) {
  return blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text);
}

function inputText(input) {
  if (!input || typeof input !== 'object') {
    return '';
  }

  for (const key of INPUT_KEYS) {
    if (typeof input[key] === 'string' && input[key]) {
      return input[key];
    }
  }

  return JSON.stringify(input);
}

function claudeParts(row, role) {
  const message = row.message ?? {};

  if (role === 'title') {
    const text = row[TITLE_FIELDS[row.type]];

    return typeof text === 'string' ? [{ text, tool: null }] : [];
  }

  if (row.type === 'system') {
    return typeof row.content === 'string' ? [{ text: row.content, tool: null }] : [];
  }

  if (role === 'human') {
    return textBlocks(blocksOf(message.content))
      .filter((t) => !CLAUDE_INJECTED.test(t))
      .map((text) => ({ text, tool: null }));
  }

  if (role === 'assistant') {
    return textBlocks(blocksOf(message.content)).map((text) => ({ text, tool: null }));
  }

  if (role === 'tool_result') {
    const parts = [];

    for (const b of blocksOf(message.content)) {
      if (b?.type !== 'tool_result') {
        continue;
      }

      const text =
        typeof b.content === 'string' ? b.content : textBlocks(blocksOf(b.content)).join('\n');

      if (text) {
        parts.push({ text, tool: null });
      }
    }

    return parts;
  }

  if (role === 'tool_use') {
    return blocksOf(message.content)
      .filter((b) => b?.type === 'tool_use')
      .map((b) => ({ text: inputText(b.input), tool: typeof b.name === 'string' ? b.name : null }))
      .filter((p) => p.text);
  }

  return [];
}

function codexMessageTexts(payload, type) {
  return (Array.isArray(payload.content) ? payload.content : [])
    .filter((c) => c?.type === type && typeof c.text === 'string')
    .map((c) => c.text);
}

function codexParts(row, role) {
  const payload = row.payload ?? {};

  if (row.type === 'realtime_item') {
    return typeof payload.text === 'string' ? [{ text: payload.text, tool: null }] : [];
  }

  if (role === 'human') {
    return codexMessageTexts(payload, 'input_text')
      .filter((t) => !CODEX_INJECTED.test(t))
      .map((text) => ({ text, tool: null }));
  }

  if (role === 'assistant') {
    return codexMessageTexts(payload, 'output_text').map((text) => ({ text, tool: null }));
  }

  if (role === 'tool_use') {
    const item = payload.item ?? {};

    if (item.type === 'CommandExecution') {
      const argv = Array.isArray(item.command) ? item.command : [];
      const command = typeof argv[2] === 'string' ? argv[2] : argv.join(' ');
      const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      const text = output ? `${command}\n${output}` : command;

      return text ? [{ text, tool: 'shell' }] : [];
    }

    if (item.type === 'McpToolCall') {
      const args = item.arguments === undefined ? '' : JSON.stringify(item.arguments);
      const result = textBlocks(blocksOf(item.result?.content)).join('\n');
      const text = [args, result].filter(Boolean).join('\n');
      const tool = typeof item.tool === 'string' ? item.tool : 'mcp';

      return text ? [{ text, tool }] : [];
    }
  }

  return [];
}

const AGY_USER_REQ = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const AGY_VOICE_INST = /<voice_instructions>[\s\S]*?<\/voice_instructions>\s*/g;
const AGY_TALKER = /<talker_agent_context>\s*([\s\S]*?)\s*<\/talker_agent_context>/;

function decodeAgyArgs(raw) {
  if (!raw || typeof raw !== 'object') {
    return {};
  }

  const out = {};

  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') {
      out[k] = v;

      continue;
    }

    try {
      out[k] = JSON.parse(v);
    } catch {
      out[k] = v;
    }
  }

  return out;
}

function antigravityParts(row, role) {
  if (role === 'human') {
    const raw = String(row.content ?? '');
    const body = AGY_USER_REQ.exec(raw)?.[1] ?? raw;
    const talker = AGY_TALKER.exec(body)?.[1];
    const cleaned = talker ? talker.trim() : body.replace(AGY_VOICE_INST, '').trim();

    return cleaned ? [{ text: cleaned, tool: null }] : [];
  }

  if (role === 'assistant' || role === 'tool_use') {
    const parts = [];

    if (typeof row.content === 'string' && row.content.trim()) {
      parts.push({ text: row.content, tool: null });
    }

    for (const tc of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
      const text = inputText(decodeAgyArgs(tc?.args));

      if (text) {
        parts.push({ text, tool: typeof tc?.name === 'string' ? tc.name : null });
      }
    }

    return parts;
  }

  if (role === 'tool_result') {
    const text = typeof row.content === 'string' ? row.content : '';

    return text ? [{ text, tool: null }] : [];
  }

  return [];
}

// The searchable texts of a decoded row for the role classify() gave it, each with the tool
// name when the text is a tool call.
export function partsOf(row, role) {
  if (!row || !role) {
    return [];
  }

  if (typeof row.step_index === 'number') {
    return antigravityParts(row, role);
  }

  const codex = typeof row.payload === 'object' && row.payload !== null;

  return codex ? codexParts(row, role) : claudeParts(row, role);
}

export function textOf(row, role) {
  return partsOf(row, role).map((p) => p.text);
}

// Match on decoded text, keeping enough context to identify the conversation.
export function excerptOf(text, match, width = 240) {
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
    const hit = match(line);

    if (hit < 0) {
      continue;
    }

    const start = Math.max(0, hit - 40);
    const excerpt = start ? '…' + line.slice(start) : line;

    return excerpt.length > width ? excerpt.slice(0, width - 1) + '…' : excerpt;
  }

  return null;
}

// Subagent files are grouped under their parent's conversation.
export function keyOfPath(path) {
  const parts = String(path).split('/');
  const file = parts[parts.length - 1] ?? '';
  const stem = file.replace(/\.jsonl$/, '');

  if (file.startsWith('rollout-')) {
    const id = stem.match(/[0-9a-f-]{36}$/)?.[0] ?? stem;

    return { k: id, program: 'codex', origin: 'main' };
  }

  if (file === 'transcript.jsonl') {
    const brainIdx = parts.lastIndexOf('brain');
    const id = brainIdx >= 0 ? (parts[brainIdx + 1] ?? '') : '';

    if (UUID.test(id)) {
      return { k: id, program: 'antigravity', origin: 'main' };
    }
  }

  if (file.startsWith('agent-')) {
    const at = parts.indexOf('subagents');
    const parent = at > 0 ? parts[at - 1] : '';
    const k = UUID.test(parent) ? parent : stem;

    return { k, program: 'claude', origin: 'subagent' };
  }

  return { k: stem, program: 'claude', origin: 'main' };
}

// Decodes a slice of JSON string content without parsing it: the slice may be cut mid-escape
// at either end, and a dangling backslash is dropped.
const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };

export function unescapeJson(s) {
  return s.replace(/\\(u[0-9a-fA-F]{4}|.)?/gs, (_m, e) => {
    if (!e) {
      return '';
    }

    if (e.length === 5) {
      return String.fromCharCode(parseInt(e.slice(1), 16));
    }

    return ESCAPES[e] ?? e;
  });
}
