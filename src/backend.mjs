// Select one backend per operation. An unsupported operation must never fall back.
import { parseSendArgs } from './send-args.mjs';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const BACKENDS = ['herdr', 'rex', 't3'];

export const CONFIG = join(homedir(), '.config/herd/backend');

// Callers can distinguish refusal reasons without parsing terminal output.
export const EXIT = {
  unsupported: 3,
  notYetBuilt: 4,
  down: 5,
  wrongBackend: 6,
};

/** A refusal herd prints as is and exits with `code`; nothing was done. */
export class Refusal extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** The environment can't do it. Permanent. */
export class Unsupported extends Refusal {
  constructor(op, backend, why) {
    super(`herd ${op}: not supported on ${backend} (${why})`, EXIT.unsupported);
  }
}

/** Possible on that environment, not ported yet. */
export class NotYetBuilt extends Refusal {
  constructor(op, backend, why = '') {
    super(`herd ${op}: not yet built for ${backend}${why ? ` (${why})` : ''}`, EXIT.notYetBuilt);
  }
}

/** The backend isn't running or answered with something unreadable: never an empty list. */
export class BackendDown extends Refusal {
  constructor(backend, why) {
    super(`${backend} is not running or unreadable (${why})`, EXIT.down);
  }
}

// Commands whose words after the address are a message: there the flag counts only before the
// command word, so text that mentions --backend is never cut.
const CARRIES_TEXT = new Set(['send', 'resend', 't3', 'search', 'type']);

// Options on `herd new` that consume the following argument (so a value matching `--backend*` is
// never mistaken for the backend selector).
const NEW_VALUE_FLAGS = new Set(['--space', '--name', '--task', '--like', '--wait-agent']);

/**
 * The backend for this call and how it was chosen, with `--backend <name>` taken out of argv.
 * Throws a Refusal for an unknown name.
 */
export function selectBackend(argv, { config = CONFIG } = {}) {
  const { name, rest } = backendFlag(argv);

  if (name !== null) {
    return { name: known(name, '--backend'), how: '--backend', argv: rest };
  }

  const saved = readConfig(config);

  if (saved !== null) {
    return { name: known(saved, config), how: config, argv: rest };
  }

  return { name: 'herdr', how: 'default', argv: rest };
}

function backendFlag(argv) {
  const found = flagPositions(argv).filter((i) => isFlag(argv[i]));

  if (found.length > 1) {
    throw new Refusal('herd: --backend given twice; give it once', 2);
  }

  const at = found[0];

  if (at === undefined) {
    return { name: null, rest: argv };
  }

  if (argv[at] === '--backend') {
    const name = argv[at + 1];

    if (name === undefined || name.startsWith('-')) {
      throw new Refusal('herd: --backend needs a name (herdr, rex or t3)', 2);
    }

    return { name, rest: [...argv.slice(0, at), ...argv.slice(at + 2)] };
  }

  return { name: argv[at].slice(10), rest: [...argv.slice(0, at), ...argv.slice(at + 1)] };
}

const isFlag = (arg) => arg === '--backend' || Boolean(arg?.startsWith('--backend='));

// Where the flag may stand: anywhere before `--`, except for commands that carry free text,
// where it is accepted only before the command word so text after it is never altered.
function flagPositions(argv) {
  let word = 0;

  while (word < argv.length && (argv[word].startsWith('--') || argv[word - 1] === '--backend')) {
    if (argv[word] === '--') {
      break;
    }

    word++;
  }

  const dash = argv.indexOf('--');
  const limit = dash >= 0 ? dash : argv.length;
  const beforeDash = argv.map((_, i) => i).filter((i) => i < limit);

  if (CARRIES_TEXT.has(argv[word])) {
    return beforeDash.filter((i) => i < word);
  }

  if (argv[word] === 'new') {
    return beforeDash.filter((i) => !NEW_VALUE_FLAGS.has(argv[i - 1]));
  }

  return beforeDash;
}

function readConfig(path) {
  let text;

  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      return null;
    }

    throw new Refusal(`herd: can't read ${path} (${e.message})`, 2);
  }

  return text.trim();
}

function known(name, source) {
  if (!BACKENDS.includes(name)) {
    throw new Refusal(`herd: ${source} names "${name}", not a backend (herdr, rex or t3)`, 2);
  }

  return name;
}

/** Valid Rex address: `rex:` + optional `block:` + 8 leading hex chars + up to 28 hex/dash chars. */
export const REX_ADDRESS_RE = /^rex:(?:block:)?[0-9a-f]{8}(?:[0-9a-f-]{0,28})?$/i;

/**
 * The backend an address belongs to: `rex:<block>` / `rex:block:<uuid>` (case-insensitive,
 * requiring 8 leading hex chars so all-hyphen strings like `rex:--------` return `null`),
 * `t3:<thread>`, `hc:<terminal>`, or a bare Herdr terminal.
 */
export function addressBackend(address) {
  const lower = String(address).toLowerCase();

  if (lower.startsWith('rex:')) {
    return REX_ADDRESS_RE.test(lower) ? 'rex' : null;
  }

  if (lower.startsWith('t3:')) {
    return 't3';
  }

  if (lower.startsWith('hc:')) {
    return 'herdr';
  }

  return 'herdr';
}

/** Strips an optional `hc:` prefix from a Herdr address (`hc:t7` -> `t7`). */
export function stripHcPrefix(address) {
  const text = String(address);

  return text.toLowerCase().startsWith('hc:') ? text.slice(3) : text;
}

/**
 * Refuses malformed `rex:` addresses (exit 2) or addresses from another backend (exit 6).
 * Never re-routes: an address from an old `herd ls` must not reach a different agent after a
 * switch.
 */
export function checkAddresses(op, addresses, backend) {
  for (const address of addresses) {
    const owner = addressBackend(address);

    if (owner === null) {
      throw new Refusal(
        `herd ${op}: ${address} is not a valid rex address (expected rex:<8+ hex chars> or ` +
          'rex:block:<uuid>); nothing was done',
        2
      );
    }

    if (owner !== backend) {
      throw new Refusal(
        `herd ${op}: ${address} is a ${owner} address and herd is on ${backend}; nothing was ` +
          `done (herd --backend ${owner} ${op} …)`,
        EXIT.wrongBackend
      );
    }
  }
}

// Positionals that name sessions, per command (the rest is text or values).
const ADDRESSED = {
  last: 'first',
  deep: 'first',
  get: 'first',
  keys: 'first',
  type: 'first',
  focus: 'first',
  close: 'all',
  away: 'all',
  ack: 'all',
};

function optionValue(argv, name) {
  const prefix = `${name}=`;
  const eq = argv.find((a) => a.startsWith(prefix));

  if (eq) {
    const val = eq.slice(prefix.length);

    return val ? [val] : [];
  }

  const at = argv.indexOf(name);

  if (at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--')) {
    return [argv[at + 1]];
  }

  return [];
}

/** The addresses a command's argv names, for checkAddresses. */
export function addressesOf(command, argv) {
  if (command === 'send') {
    const { address } = parseSendArgs(argv);

    return address ? [address] : [];
  }

  const kind = ADDRESSED[command];

  if (kind === 'first') {
    return argv.filter((a) => !a.startsWith('--')).slice(0, 1);
  }

  if (kind === 'all') {
    return argv.filter((a) => !a.startsWith('--'));
  }

  if (command === 'read') {
    const value = argv.indexOf('--lines') + 1;

    return argv.filter((a, i) => !a.startsWith('--') && !(value > 0 && i === value)).slice(0, 1);
  }

  if (command === 'resend') {
    return optionValue(argv, '--to');
  }

  if (command === 'new') {
    const dash = argv.indexOf('--');

    return optionValue(dash < 0 ? argv : argv.slice(0, dash), '--like');
  }

  if (command === 'tidy') {
    const values = ['--stale-days', '--every', '--settle-hours'].map(
      (name) => argv.indexOf(name) + 1
    );

    return argv.filter((a, i) => !a.startsWith('--') && !values.some((v) => v > 0 && i === v));
  }

  return [];
}

/** `herd backend`: which one is active, how it was chosen, and what it can do. */
export function backendReport(selected, capabilities) {
  const table = capabilities[selected.name];
  const width = Math.max(...Object.keys(table).map((op) => op.length));
  const lines = [
    `backend: ${selected.name} (${selected.how === 'default' ? 'default; no --backend and no ' + CONFIG : 'from ' + selected.how})`,
    '',
  ];

  for (const [op, can] of Object.entries(table)) {
    lines.push(`  ${op.padEnd(width)}  ${can}`);
  }

  lines.push('', `switch for one call: herd --backend <herdr|rex|t3> <command> …`);
  lines.push(`set a default: put rex, herdr or t3 in ~/.config/herd/backend`);

  return lines.join('\n');
}

export function flags(argv) {
  const named = new Set(argv.filter((a) => a.startsWith('--')));
  const rest = argv.filter((a) => !a.startsWith('--'));

  return { has: (f) => named.has(f), rest };
}
