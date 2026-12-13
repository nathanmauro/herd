// The flags `herd send` takes before the address. One given after the address, as the text's
// first or last word, is almost always a misplaced flag: refused, with `--` to send it as text.
const SEND_FLAGS = new Set(['--lead', '--resume', '--force']);

// Takes a value: the session the caller checked was in the pane.
const EXPECT_FLAG = '--expect-session';

export const SEND_USAGE =
  'usage: herd send [--lead] [--resume] [--force] [--expect-session <id>] <t> [--] <text…>';

/**
 * Parses `[--lead] [--resume] [--force] <address> [--] <text…>`. Flags count only before
 * `<address>`, so a message body mentioning `--lead` or `--resume` is never altered. `error`
 * names a flag in the wrong place: an unknown one where the address goes, or a send flag as the
 * text's first or last word.
 */
export function parseSendArgs(argv) {
  const flags = { lead: false, resume: false, force: false, expectSession: null };
  let i = 0;
  let bareExpect = false;

  while (i < argv.length && (SEND_FLAGS.has(argv[i]) || argv[i] === EXPECT_FLAG)) {
    if (argv[i] === EXPECT_FLAG) {
      if (flags.expectSession || bareExpect) {
        return { error: '--expect-session may only be specified once' };
      }

      const value = argv[i + 1];

      // The id, the address and some text must all follow, or the address was taken for the id.
      bareExpect = !value || value.startsWith('-') || argv.length < i + 4;
      flags.expectSession = bareExpect ? null : value;
      i += bareExpect ? 1 : 2;
      continue;
    }

    flags[argv[i].slice(2)] = true;
    i++;
  }

  const address = argv[i] ?? null;
  let words = argv.slice(i + 1);
  const literal = words[0] === '--';

  if (literal) {
    words = words.slice(1);
  }

  const text = words.join(' ').trim();
  let error = null;

  const misplaced = literal
    ? null
    : [words[0], words.at(-1)].find((w) => SEND_FLAGS.has(w) || w === EXPECT_FLAG);

  if (bareExpect) {
    error = `${EXPECT_FLAG} takes a session id before the address; nothing was sent. ${SEND_USAGE}`;
  } else if (address?.startsWith('-')) {
    error = `herd send has no ${address} flag; nothing was sent. ${SEND_USAGE}`;
  } else if (misplaced) {
    const flag = misplaced;

    error =
      `${flag} after the text: put it before the address (herd send ${flag} ${address} …), ` +
      `or send it as text with herd send ${address} -- …; nothing was sent`;
  }

  return { ...flags, address, text, error };
}
