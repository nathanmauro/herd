// `herd sends --backfill`: rebuild the outbox from a sender's own transcript. Each Bash tool call
// that ran `herd send` is parsed back into its target and text, logged with the result herd gave
// at the time, then verified against every transcript on disk like any other send.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HOLE, intakeIndex, mark, receiptAnywhere, record, sends } from './outbox.mjs';

// Sender transcripts can be hundreds of MB; a backfill reads them whole.
const BACKFILL_BYTES = 1024 * 1024 * 1024;

// ---- A small shell reader: enough of sh to recover `herd send` words -------------------------

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

// Heredoc bodies written to files earlier in the same command (`cat > $S/x.txt <<'EOF'`), so a
// later `"$(cat $S/x.txt)"` resolves even after the scratch file is gone.
function heredocFiles(command, vars) {
  const files = new Map();
  const re = /cat\s+>>?\s*("?)([^\s"<]+)\1\s*<<-?\s*(['"]?)(\w+)\3[^\n]*\n([\s\S]*?)\n\4(?=\n|$)/g;

  for (const hit of command.matchAll(re)) {
    files.set(expandVars(hit[2], vars), hit[5]);
  }

  return files;
}

function expandVars(word, vars) {
  return word.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, name) => vars[name] ?? all);
}

// `$(…)`: a `cat <file>` reads the file (or a heredoc body seen earlier); anything else is a
// hole the matcher steps over.
function substitute(inner, ctx) {
  const cat = /^\s*cat\s+("?)([^\s"]+)\1\s*$/.exec(inner);

  if (!cat) {
    return HOLE;
  }

  const path = expandVars(cat[2], ctx.vars);

  if (ctx.files.has(path)) {
    return ctx.files.get(path).replace(/\n+$/, '');
  }

  try {
    return readFileSync(path, 'utf8').replace(/\n+$/, '');
  } catch {
    return HOLE;
  }
}

// The closing paren of a `$(` at `i` (just past the `(`), skipping nested parens and quotes.
function closeParen(s, i) {
  let depth = 1;
  let quote = null;

  for (; i < s.length; i++) {
    const c = s[i];

    if (quote) {
      if (c === '\\' && quote === '"') {
        i++;
      } else if (c === quote) {
        quote = null;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === '(') {
      depth++;
    } else if (c === ')' && --depth === 0) {
      return i;
    }
  }

  return -1;
}

function dollar(s, i, ctx) {
  if (s[i + 1] === '(') {
    const end = closeParen(s, i + 2);

    if (end < 0) {
      return { text: HOLE, next: s.length };
    }

    return { text: substitute(s.slice(i + 2, end), ctx), next: end + 1 };
  }

  const name = /^\{?([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!])\}?/.exec(s.slice(i + 1));

  if (!name) {
    return { text: '$', next: i + 1 };
  }

  return { text: ctx.vars[name[1]] ?? HOLE, next: i + 1 + name[0].length };
}

// Words from `s` at `i` up to the end of the simple command (`|`, `;`, `&`, a redirect or an
// unquoted newline).
export function wordsAt(s, i, ctx) {
  const words = [];
  let word = null;

  const push = () => {
    if (word !== null) {
      words.push(word);
    }

    word = null;
  };

  while (i < s.length) {
    const c = s[i];

    if (c === ' ' || c === '\t') {
      push();
      i++;
    } else if (c === '\\' && s[i + 1] === '\n') {
      i += 2;
    } else if ('|;&\n'.includes(c) || ((c === '>' || c === '<') && word === null)) {
      break;
    } else if (/^\d>/.test(s.slice(i, i + 2)) && word === null) {
      break;
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);

      word = (word ?? '') + s.slice(i + 1, end < 0 ? s.length : end);
      i = end < 0 ? s.length : end + 1;
    } else if (c === '$' && s[i + 1] === "'") {
      const end = s.indexOf("'", i + 2);
      const body = s.slice(i + 2, end < 0 ? s.length : end);

      word = (word ?? '') + body.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\'/g, "'");
      i = end < 0 ? s.length : end + 1;
    } else if (c === '"') {
      let out = '';

      i++;

      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && '"\\$`\n'.includes(s[i + 1])) {
          out += s[i + 1] === '\n' ? '' : s[i + 1];
          i += 2;
        } else if (s[i] === '$') {
          const got = dollar(s, i, ctx);

          out += got.text;
          i = got.next;
        } else if (s[i] === '`') {
          const end = s.indexOf('`', i + 1);

          out += HOLE;
          i = end < 0 ? s.length : end + 1;
        } else {
          out += s[i];
          i++;
        }
      }

      word = (word ?? '') + out;
      i++;
    } else if (c === '$') {
      const got = dollar(s, i, ctx);

      word = (word ?? '') + got.text;
      i = got.next;
    } else {
      word = (word ?? '') + c;
      i++;
    }
  }

  push();

  return words;
}

// Variables a command sets for itself before it sends (`S=/tmp/x` on its own line).
function assignments(command) {
  const vars = {};

  for (const line of command.split('\n')) {
    const hit = ASSIGN.exec(line.trim());

    if (hit && !/[;&|]/.test(hit[2])) {
      const [value] = wordsAt(hit[2], 0, { vars, files: new Map() });

      vars[hit[1]] = value ?? '';
    }
  }

  return vars;
}

// Every `herd send` (including `herd --backend <name> send`) a Bash command ran.
export function sendsInCommand(command) {
  const vars = assignments(command);
  const ctx = { vars, files: heredocFiles(command, vars) };
  const out = [];
  const re = /(^|[\s;&|(])herd(?:\s+--backend(?:=|\s+)(herdr|rex|t3))?\s+send\s/g;

  for (const hit of command.matchAll(re)) {
    // Inside a heredoc body or a quoted string is text about a send, not one.
    const before = command.slice(0, hit.index);

    if ((before.match(/"/g) ?? []).length % 2 === 1) {
      continue;
    }

    const words = wordsAt(command, hit.index + hit[0].length, ctx);
    const flags = [];
    let i = 0;

    while (i < words.length && /^--(lead|resume)$/.test(words[i])) {
      flags.push(words[i++]);
    }

    const target = words[i];
    const text = words
      .slice(i + 1)
      .join(' ')
      .trim();

    if (!target || target.startsWith('-') || target.includes(HOLE) || !text) {
      continue;
    }

    const inferred = target.startsWith('rex:') ? 'rex' : target.startsWith('t3:') ? 't3' : null;
    const backend = hit[2] ?? inferred;

    out.push({ target, text, flags, ...(backend ? { backend } : {}) });
  }

  return out;
}

// ---- Transcript walk ----------------------------------------------------------------------------

function filesOf(paths) {
  return paths.flatMap((path) => {
    if (statSync(path).isDirectory()) {
      return readdirSync(path)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => join(path, name));
    }

    return [path];
  });
}

const resultText = (content) =>
  typeof content === 'string'
    ? content
    : (content ?? []).map((part) => part?.text ?? '').join('\n');

// Bash calls running `herd send` at or after `since`, with herd's printed result.
export function sendCalls(paths, since) {
  const calls = [];

  for (const path of filesOf(paths)) {
    if (statSync(path).mtimeMs < since) {
      continue;
    }

    const pending = new Map();

    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!(line.includes('herd') && line.includes('send')) && !line.includes('tool_result')) {
        continue;
      }

      let row;

      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }

      for (const part of row.message?.content ?? []) {
        if (
          part?.type === 'tool_use' &&
          part.name === 'Bash' &&
          Date.parse(row.timestamp) >= since
        ) {
          const found = sendsInCommand(String(part.input?.command ?? ''));

          if (found.length) {
            const call = {
              path,
              toolUseId: part.id,
              at: row.timestamp,
              sends: found,
              result: null,
            };

            pending.set(part.id, call);
            calls.push(call);
          }
        }

        if (part?.type === 'tool_result' && pending.has(part.tool_use_id)) {
          pending.get(part.tool_use_id).result = resultText(part.content);
        }
      }
    }
  }

  return calls.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// What herd said about the nth send of a call, as an outbox state.
function claimOf(result, target) {
  const lines = String(result ?? '').split('\n');
  const mine = lines.find((l) => l.includes(target) && /accepted by|unconfirmed|refused/.test(l));

  if (!mine) {
    return null;
  }

  if (/accepted by/.test(mine)) {
    return 'accepted';
  }

  return /refused/.test(mine) ? 'refused' : 'unconfirmed';
}

// Logs every send the transcripts show (once: ids are derived from the tool call) and verifies
// each against one index of every transcript since the first. Each user turn confirms at most
// one send, so a repeated text needs a repeated turn.
export function backfill(paths, since) {
  const calls = sendCalls(paths, since);
  const known = new Map(sends().map((s) => [s.id, s]));
  const index = intakeIndex(since, { maxBytes: BACKFILL_BYTES });
  const used = new Set();
  const report = [];

  for (const call of calls) {
    call.sends.forEach((s, n) => {
      const id = `b${call.toolUseId.slice(-10)}-${n}`;
      const claim = claimOf(call.result, s.target);

      if (!known.has(id)) {
        record(
          {
            id,
            ...(s.backend ? { backend: s.backend } : {}),
            from: { transcript: call.path },
            target: s.target,
            text: s.text,
            backfill: true,
            claim,
            program: null,
            holes: s.text.includes(HOLE),
          },
          Date.parse(call.at)
        );
      }

      const unwrappedOnly = Boolean(s.backend && s.backend !== 'herdr');
      const found = receiptAnywhere(s.text, Date.parse(call.at), index, used, null, {
        unwrappedOnly,
      });
      let state;
      let evidence;

      if (found?.kind === 'accepted') {
        used.add(found.key);
        state = 'accepted';
        evidence = `user turn in ${found.path} at ${new Date(found.at ?? 0).toISOString()}`;
      } else if (claim === 'refused') {
        state = 'failed';
        evidence = 'herd refused it at the time';
      } else {
        state = found?.kind === 'queued' ? 'queued' : 'lost';
        evidence =
          found?.kind === 'queued'
            ? `enqueued in ${found.path}, never taken`
            : `no user turn in any transcript (herd said: ${claim ?? 'no result'})`;
      }

      if (known.get(id)?.state !== state) {
        mark(
          id,
          state,
          evidence,
          found?.path ? { transcript: found.path, receipt: found.key } : {}
        );
      }

      report.push({ id, at: call.at, target: s.target, claim, state, evidence, text: s.text });
    });
  }

  return report;
}
