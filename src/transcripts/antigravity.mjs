const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const VOICE_INSTRUCTIONS_RE = /<voice_instructions>[\s\S]*?<\/voice_instructions>\s*/g;
const TALKER_CONTEXT_RE = /<talker_agent_context>\s*([\s\S]*?)\s*<\/talker_agent_context>/;
const TALKER_USER_LINE_RE = /\]\s*user:\s*"((?:[^"\\]|\\.)*)"/g;
const MODEL_CHANGE_RE = /changed setting `Model Selection` from [^\n]+? to ([^\n.]+)\./;

const SENDER_TAG = /^\[([a-z][\w-]*)\s+(voice|idle|project)\b[^\]]*\]\s*/;
const NVIM_NOTES = /^Notes from nvim on /;

const firstLine = (s) =>
  String(s ?? '')
    .split('\n')
    .find((l) => l.trim()) ?? '';

function cleanTalkerLines(block) {
  return block
    .split('\n')
    .map((line) => line.replace(/^\[[^\]]+\]\s*/, '').trim())
    .filter(Boolean)
    .join('\n');
}

// Extracts the human prompt, optional sender pill (voice, a tagged sender, nvim), and any model
// switch note.
export function parseUserStep(content) {
  const raw = String(content ?? '');
  const model = MODEL_CHANGE_RE.exec(raw)?.[1]?.trim() ?? null;
  const body = USER_REQUEST_RE.exec(raw)?.[1] ?? raw;
  const talker = TALKER_CONTEXT_RE.exec(body);

  if (talker) {
    const utterances = [...talker[1].matchAll(TALKER_USER_LINE_RE)].map((m) => m[1].trim());
    const lastSpoken = utterances.filter(Boolean).pop() ?? '';
    const remainder = body.replace(VOICE_INSTRUCTIONS_RE, '').replace(TALKER_CONTEXT_RE, '').trim();
    const text = remainder || lastSpoken || firstLine(cleanTalkerLines(talker[1]));
    const fullText = [cleanTalkerLines(talker[1]), remainder].filter(Boolean).join('\n\n');

    return {
      text,
      fullText: fullText || text,
      from: { kind: 'voice', name: 'voice' },
      model,
    };
  }

  const cleaned = body.replace(VOICE_INSTRUCTIONS_RE, '').trim();
  const tag = SENDER_TAG.exec(cleaned);

  if (tag) {
    const stripped = cleaned.slice(tag[0].length);

    return {
      text: stripped,
      fullText: stripped,
      from: { kind: 'tag', by: tag[1], name: tag[2] },
      model,
    };
  }

  if (NVIM_NOTES.test(cleaned)) {
    return {
      text: cleaned,
      fullText: cleaned,
      from: { kind: 'nvim', name: 'notes' },
      model,
    };
  }

  return { text: cleaned, fullText: cleaned, from: null, model };
}
