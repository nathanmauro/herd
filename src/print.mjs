// What herd prints for a person. Tab names, transcripts, screens and server answers come from
// programs herd doesn't control, and a terminal obeys an escape sequence in any of them.

// Every control character but newline and tab, and the marks that reorder text on screen.
const UNPRINTABLE = /(?![\n\t])\p{Cc}|[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** `text` without the characters a terminal acts on. Newlines and tabs stay. */
export const printable = (text) => String(text ?? '').replace(UNPRINTABLE, '');

/** A name on one line: a newline in a tab's name would read as another row. */
export const oneLine = (name) => printable(String(name ?? '').replace(/\s+/g, ' ')).trim();

/** Where a session is: its space and tab, on one line. */
export const placeOf = ({ space, tab }) => `${oneLine(space)} / ${oneLine(tab)}`;

// JSON.stringify escapes control characters below 0x20 only; the rest a terminal can obey too.
const escaped = (json) =>
  json.replace(UNPRINTABLE, (c) => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`);

/**
 * Prints a command's result. JSON that was asked for keeps its data: a character the terminal acts
 * on goes out as a \u escape, not dropped.
 */
export function say(result, args = []) {
  console.log(args.includes('--json') && isJson(result) ? escaped(result) : printable(result));
}

function isJson(text) {
  try {
    JSON.parse(text);

    return true;
  } catch {
    return false;
  }
}
