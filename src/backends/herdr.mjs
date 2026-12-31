// Translate Herdr Core and desktop commands into the shared terminal model.
import { execFileSync } from 'node:child_process';
import { BackendDown, Unsupported } from '../backend.mjs';

export function run(file, args, timeout = 20000, options = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
}

export const json = (file, args, timeout) => JSON.parse(run(file, args, timeout));

/** Parses `hc`'s structured JSON error `{ error: { kind, message, hint } }` if present. */
export function parseHcError(error) {
  const raw = String(error?.stderr ?? error?.stdout ?? '').trim();

  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);

    return parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
  } catch {
    return null;
  }
}

export function hcErrorMessage(error) {
  if (error.code === 'ENOENT') {
    return `put ${error.path} on PATH and start Herdr, or try herd demo offline`;
  }

  return (
    parseHcError(error)?.message ||
    error?.stderr?.toString().trim() ||
    error?.message ||
    'hc failed'
  );
}

/** True when `hc` / `herdr-app` is unreachable, missing, or timed out. */
export function isHcDown(error) {
  if (!error) {
    return false;
  }

  if (error.code === 'ENOENT' || error.code === 'ETIMEDOUT' || error.status === 5) {
    return true;
  }

  return parseHcError(error)?.kind === 'unavailable';
}

/** True when `hc` affirmatively reports the target terminal does not exist. */
export function isHcNotFound(error) {
  if (!error) {
    return false;
  }

  const parsed = parseHcError(error);

  if (parsed?.kind === 'not_found') {
    return true;
  }

  return error.status === 3 && /no terminal\b/i.test(String(error.stderr ?? ''));
}

function wrapDown(fn) {
  try {
    return fn();
  } catch (e) {
    if (isHcDown(e)) {
      throw new BackendDown('herdr', hcErrorMessage(e));
    }

    throw e;
  }
}

/** Environment without `HC_TERMINAL_ID` / `HC_SCOPE` so `hc` never tags input with `<hc from=…>`. */
export function untaggedEnv(base = process.env) {
  const env = { ...base };

  delete env.HC_TERMINAL_ID;
  delete env.HC_SCOPE;

  return env;
}

export { normalizeHerdrKey } from '../keys.mjs';

/** Turns raw text into `hc keys` tokens without appending Enter. */
export function textToHerdrKeys(text) {
  const tokens = [];
  const chars = [...String(text)];

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];

    if (ch === ' ') {
      tokens.push('space');
    } else if (ch === '\t') {
      tokens.push('tab');
    } else if (ch === '\r') {
      if (chars[i + 1] === '\n') {
        i++;
      }

      tokens.push('enter');
    } else if (ch === '\n') {
      tokens.push('enter');
    } else {
      const code = ch.codePointAt(0);

      if (code < 0x20 || code === 0x7f) {
        throw new Unsupported('type', 'herdr', 'hc keys cannot send raw control characters');
      }

      tokens.push(ch);
    }
  }

  return tokens;
}

/** `herdr-app ls` with what hc sees in front of each terminal, view panes dropped. */
export function herdrWindow(withForeground, dropViews) {
  return wrapDown(() => {
    const terminals = json('hc', ['ls', '--json']).terminals;

    return dropViews(withForeground(json('herdr-app', ['ls']), terminals), terminals);
  });
}

export function herdrDo(command, args) {
  return wrapDown(() => {
    const r = json('herdr-app', ['do', command, JSON.stringify(args)]);

    if (r.error) {
      throw new Error(`${command}: ${r.error}`);
    }

    return r;
  });
}

// hc's record of a terminal: its labels (pins) and foreground process.
export const terminalDetail = (address) => wrapDown(() => json('hc', ['get', address, '--json']));

// A slash can also be part of a tab name. Never infer the machine from a bare terminal ID.
export function matchesTerminal(address, detail) {
  if (address.includes('/') && !/^[\w.-]+\/t[a-z0-9]+$/i.test(address)) {
    return false;
  }

  return detail?.address === address;
}

/**
 * Tri-state `hc get <address> --json`: `{ ok: true, detail }`, `{ ok: false, notFound: true, message }`,
 * or throws `BackendDown` (exit 5) when `hc` is unreachable.
 */
export function getTerminal(address, timeout = 10000) {
  try {
    return { ok: true, detail: json('hc', ['get', address, '--json'], timeout) };
  } catch (e) {
    if (isHcNotFound(e)) {
      return { ok: false, notFound: true, message: hcErrorMessage(e) };
    }

    if (isHcDown(e)) {
      throw new BackendDown('herdr', hcErrorMessage(e));
    }

    throw e;
  }
}

// The tab Herdr.app shows now: `{ ok, tab }`, or `{ ok: false, why }`.
export function focusedTab() {
  try {
    return { ok: true, tab: json('herdr-app', ['status']).tab ?? null };
  } catch (e) {
    return { ok: false, why: e.stderr?.toString().trim() || e.message };
  }
}

/** The terminal's screen and history as hc prints it. */
export const screenOf = (address, lines = null) =>
  wrapDown(() =>
    run('hc', lines === null ? ['read', address] : ['read', '--lines', String(lines), address])
  );

/** Presses named keys on a Herdr terminal with caller identity scrubbed. */
export function pressKeys(address, keys) {
  return wrapDown(() => run('hc', ['keys', '--', address, ...keys], 20000, { env: untaggedEnv() }));
}

/**
 * Types raw text into a Herdr terminal without `<hc from=…>`, without logging, and without
 * auto-Enter. `hc send` always appends Enter, so `--paste` is unsupported on Herdr.
 */
export function typeText(address, text, { paste = false } = {}) {
  if (paste) {
    throw new Unsupported(
      'type --paste',
      'herdr',
      'hc has no paste-without-Enter primitive (hc send always appends Enter)'
    );
  }

  return pressKeys(address, textToHerdrKeys(text));
}

/** What `herd backend` prints for Herdr: everything herd does today. */
export const capabilities = {
  self: 'yes (pane env + PID ancestry)',
  ls: 'yes',
  get: 'yes',
  last: 'yes',
  deep: 'yes',
  read: 'yes ([lines | --lines N] [--json])',
  keys: 'yes',
  type: 'partial: raw keys without Enter; --paste refuses (hc send always appends Enter)',
  send: 'yes (--lead, --resume)',
  sends: 'yes',
  resend: 'yes',
  focus: 'yes',
  close: 'yes',
  away: 'yes',
  ack: 'yes (read cursor + Herdr seen mark)',
  tidy: 'yes (plan, --apply, --auto)',
  snapshot: 'yes',
  restore: 'yes',
  new: 'yes',
  search: 'yes (transcripts on disk)',
  recent: 'yes (transcripts on disk)',
};
