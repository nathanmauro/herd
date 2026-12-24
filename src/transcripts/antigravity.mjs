// No \s* beside the lazy group: a long run of spaces in a prompt would then take quadratic time.
// taggedText trims instead.
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const VOICE_INSTRUCTIONS_RE = /<voice_instructions>[\s\S]*?<\/voice_instructions>\s*/g;
const TALKER_CONTEXT_RE = /<talker_agent_context>([\s\S]*?)<\/talker_agent_context>/;
const TALKER_USER_LINE_RE = /\]\s*user:\s*"((?:[^"\\]|\\.)*)"/g;
const MODEL_CHANGE_RE = /changed setting `Model Selection` from [^\n]+? to ([^\n.]{1,200})\./;

const SENDER_TAG = /^\[([a-z][\w-]*)\s+(voice|idle|project)\b[^\]]*\]\s*/;
const NVIM_NOTES = /^Notes from nvim on /;

const taggedText = (re, raw) => re.exec(raw)?.[1].trim() ?? null;

/** The prompt inside a user step's USER_REQUEST tags, or null without them. */
export const userRequestOf = (raw) => taggedText(USER_REQUEST_RE, raw);

/** What a voice step's talker block holds, or null without one. */
export const talkerOf = (raw) => taggedText(TALKER_CONTEXT_RE, raw);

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
  const body = userRequestOf(raw) ?? raw;
  const talker = talkerOf(body);

  if (talker !== null) {
    const utterances = [...talker.matchAll(TALKER_USER_LINE_RE)].map((m) => m[1].trim());
    const lastSpoken = utterances.filter(Boolean).pop() ?? '';
    const remainder = body.replace(VOICE_INSTRUCTIONS_RE, '').replace(TALKER_CONTEXT_RE, '').trim();
    const text = remainder || lastSpoken || firstLine(cleanTalkerLines(talker));
    const fullText = [cleanTalkerLines(talker), remainder].filter(Boolean).join('\n\n');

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
