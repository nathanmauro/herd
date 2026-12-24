// herd new: open an agent in a project, on whichever backend herd is on. One command for what
// callers do today with `herdr-app do tab.new` directly.
//
//   herd new <folder> [--space <name> | --like <t>] [--name <tab>] [--task <text>]
//                     [--wait-agent <name>] [--focus | --no-focus] [--json] [-- <argv…>]
//
// The agent (default `claude`) starts in <folder>, in a new tab behind the shown one (unless
// `--focus`), in the space matching <folder> or its name (or `--space`, or `--like <t>`'s space),
// made when there's none. Cross-backend pane env vars are scrubbed from the spawned command so a
// pane never inherits both Herdr and Rex identities. An optional spawn guard hook can veto a
// launch.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Refusal, checkAddresses } from './backend.mjs';
import {
  HERDR_ENV_STRIP,
  REX_ENV_STRIP,
  blockAddress,
  disambiguateBlockAddress,
  uuidOf,
} from './backends/rex.mjs';
import { hookArgv, spawnGuardHook } from './hooks.mjs';
import { oneLine, placeOf } from './print.mjs';
import { shellQuote } from './snapshot.mjs';

const USAGE =
  'usage: herd new <folder> [--space <name> | --like <t>] [--name <tab>] [--task <text>] ' +
  '[--wait-agent <name>] [--focus | --no-focus] [--json] [-- <argv…>]';

const VALUE_OPTIONS = ['--space', '--like', '--name', '--task', '--wait-agent'];

const WAIT_POLL_MS = 500;
const WAIT_TIMEOUT_MS = 25000;
const FAILURE_TAIL_LINES = 15;

/** The actual agent executable basename, skipping any leading `env [-u VAR] [K=V]` prefix. */
export function commandBin(argv) {
  let i = 0;

  if (Array.isArray(argv) && argv.length && basename(String(argv[0])) === 'env') {
    i = 1;

    while (i < argv.length) {
      const token = String(argv[i]);

      if (token === '-u' || token === '--unset') {
        i += 2;
      } else if (token.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        i += 1;
      } else {
        break;
      }
    }
  }

  return argv?.[i] ? basename(String(argv[i])) : '';
}

/**
 * Wrap `argv` with `env -u <VAR> ...` to unset cross-backend pane identity vars even when the
 * host multiplexer server itself inherited them from the other terminal.
 */
export function scrubEnvArgv(argv, vars) {
  if (!vars?.length) {
    return [...argv];
  }

  const already = new Set();
  const isEnv = argv.length > 0 && basename(String(argv[0])) === 'env';

  if (isEnv) {
    for (let i = 1; i < argv.length; i++) {
      if ((argv[i] === '-u' || argv[i] === '--unset') && argv[i + 1]) {
        already.add(argv[i + 1]);
        i++;
      } else if (!String(argv[i]).startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) {
        break;
      }
    }
  }

  const unsets = vars.filter((v) => !already.has(v)).flatMap((v) => ['-u', v]);

  if (!unsets.length) {
    return [...argv];
  }

  return isEnv ? [argv[0], ...unsets, ...argv.slice(1)] : ['env', ...unsets, ...argv];
}

/**
 * Parse `herd new`'s argv into `{ folder, space, spaceExplicit, like, name, task, waitAgent,
 * focus, json, argv }`, or throw a usage `Refusal` (exit 2).
 */
export function parseNew(argv) {
  const dash = argv.indexOf('--');
  const head = dash < 0 ? argv : argv.slice(0, dash);
  const command = dash < 0 ? ['claude'] : argv.slice(dash + 1);
  const values = {};
  const rest = [];
  let focus = false;
  let json = false;

  for (let i = 0; i < head.length; i++) {
    const arg = head[i];

    if (arg === '--focus') {
      focus = true;
      continue;
    }

    if (arg === '--no-focus') {
      focus = false;
      continue;
    }

    if (arg === '--json') {
      json = true;
      continue;
    }

    const eq = VALUE_OPTIONS.find((o) => arg.startsWith(`${o}=`));

    if (eq) {
      values[eq.slice(2)] = arg.slice(eq.length + 1);
      continue;
    }

    const option = VALUE_OPTIONS.find((o) => arg === o);

    if (option) {
      if (head[i + 1] === undefined) {
        throw new Refusal(`herd new: ${option} needs a value\n${USAGE}`, 2);
      }

      values[option.slice(2)] = head[++i];
      continue;
    }

    if (arg.startsWith('--')) {
      throw new Refusal(`herd new: unknown option ${arg}\n${USAGE}`, 2);
    }

    rest.push(arg);
  }

  if (values.space !== undefined && values.like !== undefined) {
    throw new Refusal(`herd new: --like and --space cannot be used together\n${USAGE}`, 2);
  }

  if (rest.length !== 1 || !command.length) {
    throw new Refusal(USAGE, 2);
  }

  const folder = resolve(rest[0].replace(/^~(?=\/|$)/, homedir()));

  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw new Refusal(`herd new: ${folder} is not a folder`, 2);
  }

  const real = realpathSync(folder);

  return {
    folder: real,
    space: values.space ?? basename(real),
    spaceExplicit: values.space !== undefined,
    like: values.like ?? null,
    name: values.name ?? null,
    task: values.task ?? null,
    waitAgent: values['wait-agent'] ?? null,
    focus,
    json,
    argv: command,
  };
}

// A first prompt as the agent takes it on its command line (Antigravity: -i).
export const promptArgs = (argv, task) => {
  if (!task) {
    return [];
  }

  return commandBin(argv) === 'agy' ? ['-i', task] : [task];
};

// The spawn guard hook gets `--check '<command>'` and refuses with stdout starting `BLOCK:`.
// No hook means no policy; a configured hook that is missing or fails blocks the launch.
export function spawnRefusal(argv, folder, { hook = spawnGuardHook(), exec = execFileSync } = {}) {
  if (!hook) {
    return null;
  }

  const shown = ['herdr-app', 'do', 'tab.new', '--folder', folder, ...argv].map(shellQuote);
  let out;

  try {
    const [program, args] = hookArgv(hook, ['--check', shown.join(' ')]);

    out = exec(program, args, {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    return `the spawn guard failed (${e.stderr?.toString().trim() || e.message}); nothing opened`;
  }

  return out.startsWith('BLOCK:') ? out.slice(6).trim() : null;
}

function sameFolder(a, b) {
  if (!a || !b) {
    return false;
  }

  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

function screenTail(readScreen, address) {
  if (typeof readScreen !== 'function' || !address) {
    return [];
  }

  try {
    const raw = String(readScreen(address) ?? '').replace(/\s+$/, '');

    return raw ? raw.split('\n').slice(-FAILURE_TAIL_LINES) : [];
  } catch {
    return [];
  }
}

function envMs(name, fallback) {
  const raw = process.env[name];

  if (raw === undefined || raw === '') {
    return fallback;
  }

  const n = Number(raw);

  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Poll `get(address)` every 0.5 s (up to 25 s) until `status.app` contains `agentName` or
 * `state === 'finished'`. Returns `{ ok: true, agentState }` or `{ ok: false, reason, tail }`.
 */
export async function waitForAgent(address, agentName, { get, screen, pollMs, timeoutMs } = {}) {
  const interval = pollMs ?? envMs('HERD_WAIT_POLL_MS', WAIT_POLL_MS);
  const limit = timeoutMs ?? envMs('HERD_WAIT_TIMEOUT_MS', WAIT_TIMEOUT_MS);
  const needle = String(agentName).toLowerCase();
  const deadline = Date.now() + limit;

  while (true) {
    let info = null;

    try {
      info = await get(address);
    } catch (e) {
      if (e?.notFound) {
        return {
          ok: false,
          reason: `${address} disappeared before ${agentName} started`,
          tail: [],
        };
      }
    }

    if (info?.state === 'finished') {
      return {
        ok: false,
        reason: `${address} exited before ${agentName} started`,
        tail: screenTail(screen, address),
      };
    }

    const app = String(info?.status?.app ?? '').toLowerCase();

    if (app && app.includes(needle)) {
      return { ok: true, agentState: info.status?.state ?? null, address: info.address ?? null };
    }

    if (Date.now() >= deadline) {
      return {
        ok: false,
        reason: `timed out after ${Math.round(limit / 1000)}s waiting for ${agentName} in ${address}`,
        tail: screenTail(screen, address),
      };
    }

    await delay(interval);
  }
}

function defaultHerdrGet(address) {
  const raw = execFileSync('hc', ['get', address, '--json'], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return JSON.parse(raw);
}

function defaultHerdrScreen(address) {
  return execFileSync('hc', ['read', address], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function stripHc(address) {
  return String(address).startsWith('hc:') ? String(address).slice(3) : String(address);
}

async function finishNew(spec, record, humanLine, waitIo, pollAddress = null) {
  if (spec.waitAgent) {
    const targetAddr = pollAddress ?? record.address;

    if (!targetAddr) {
      process.exitCode = 1;

      return spec.json
        ? JSON.stringify(
            { ...record, error: 'wait_failed', reason: 'no address returned' },
            null,
            2
          )
        : `${humanLine}\nwait failed: backend returned no address`;
    }

    const waited = await waitForAgent(targetAddr, spec.waitAgent, waitIo);

    if (!waited.ok) {
      process.exitCode = 1;

      if (spec.json) {
        return JSON.stringify(
          { ...record, error: 'wait_failed', reason: waited.reason, screenTail: waited.tail },
          null,
          2
        );
      }

      const tailBlock = waited.tail.length ? `\n${waited.tail.join('\n')}` : '';

      return `${humanLine}\nwait failed: ${waited.reason}${tailBlock}`;
    }

    record.agentState = waited.agentState;

    if (waited.address) {
      record.address = waited.address;
      record.terminal = waited.address;
    }
  }

  return spec.json ? JSON.stringify(record, null, 2) : humanLine;
}

function pickHerdrSpace(spaces, spec) {
  if (spec.like) {
    const rawTarget = stripHc(spec.like);
    const owner = spaces.find((s) =>
      (s.tabs ?? []).some((t) => (t.terminals ?? []).some((x) => x.terminal === rawTarget))
    );

    if (!owner) {
      throw new Refusal(`herd new: ${spec.like} not found in Herdr`, 1);
    }

    return owner;
  }

  if (!spec.spaceExplicit) {
    const byFolder = spaces.filter((s) => sameFolder(s.folder, spec.folder));

    if (byFolder.length === 1) {
      return byFolder[0];
    }

    if (byFolder.length > 1) {
      throw new Refusal(
        `herd new: ${byFolder.length} Herdr spaces match folder ${spec.folder}; pass --space`,
        2
      );
    }
  }

  const byName = spaces.filter((s) => s.name === spec.space);

  if (byName.length > 1) {
    throw new Refusal(
      `herd new: ${byName.length} Herdr spaces are named ${oneLine(spec.space)}; pass --space`,
      2
    );
  }

  return byName[0] ?? null;
}

/** `herd new` on Herdr: tab.new into the space by `--like`, folder, or name, else space.new. */
export async function newOnHerdr(spec, io) {
  if (spec.like) {
    checkAddresses('new', [spec.like], 'herdr');
  }

  const spaces = io.window().spaces ?? [];
  const target = pickHerdrSpace(spaces, spec);
  const name = spec.name ?? (commandBin(spec.argv) || basename(spec.argv[0]));
  const focus = Boolean(spec.focus);
  const scrubbed = scrubEnvArgv(spec.argv, REX_ENV_STRIP);
  const waitIo = {
    get: io.get ?? defaultHerdrGet,
    screen: io.screen ?? defaultHerdrScreen,
    pollMs: io.pollMs,
    timeoutMs: io.timeoutMs,
  };

  if (target) {
    const args = {
      space: target.id,
      folder: spec.folder,
      argv: scrubbed,
      name,
      focus,
      ...(spec.task ? { task: spec.task } : {}),
    };
    const out = io.act('tab.new', args);
    const address = out?.terminal ?? null;
    const spaceName = target.name || spec.space;
    const record = {
      backend: 'herdr',
      address,
      terminal: address,
      space: spaceName,
      tab: name,
      session: null,
      window: null,
      createdSpace: false,
      agentState: null,
    };

    return finishNew(
      spec,
      record,
      `opened ${address ?? 'a new tab'} in ${placeOf({ space: spaceName, tab: name })}`,
      waitIo
    );
  }

  // A space opened with its first tab; the prompt rides on the agent's command line there.
  const args = {
    name: spec.space,
    folder: spec.folder,
    tab: name,
    argv: [...scrubbed, ...promptArgs(spec.argv, spec.task)],
    focus,
  };
  const out = io.act('space.new', args);
  const address = out?.terminal ?? null;
  const record = {
    backend: 'herdr',
    address,
    terminal: address,
    space: spec.space,
    tab: name,
    session: null,
    window: null,
    createdSpace: true,
    agentState: null,
  };

  return finishNew(
    spec,
    record,
    `opened ${address ?? 'a new space'} in new space ${placeOf({ space: spec.space, tab: name })}`,
    waitIo
  );
}

/** `herd new` on Rex: a window in the Rex session matching `--like` or labeled after the space. */
export async function newOnRex(spec, io) {
  if (spec.like) {
    checkAddresses('new', [spec.like], 'rex');
  }

  const name = spec.name ?? (commandBin(spec.argv) || basename(spec.argv[0]));
  const argv = [...scrubEnvArgv(spec.argv, HERDR_ENV_STRIP), ...promptArgs(spec.argv, spec.task)];
  const focus = Boolean(spec.focus);
  let sessionId = null;
  let spaceName = spec.space;
  let list = null;
  let knownBlockIds = null;

  if (spec.like) {
    let found;

    try {
      found = io.findBlock(spec.like);
    } catch (e) {
      if (e?.notFound) {
        throw new Refusal(`herd new: ${spec.like} not found in rex`, 1);
      }

      throw e;
    }

    sessionId = found.session;
    spaceName = found.space.name || spec.space;
    knownBlockIds = Array.isArray(found.allBlockIds) ? found.allBlockIds : null;
  } else {
    list = typeof io.sessions === 'function' ? io.sessions() : io.window();
  }

  const hadExistingSessions = Array.isArray(list) ? list.length > 0 : Boolean(list?.spaces?.length);
  const opened = io.open(
    { space: spaceName, sessionId, folder: spec.folder, argv, name, focus },
    list
  );
  let address = blockAddress(opened.block);

  if (opened.block) {
    if (knownBlockIds) {
      address = disambiguateBlockAddress(opened.block, knownBlockIds);
    } else if (hadExistingSessions && typeof io.disambiguate === 'function') {
      address = io.disambiguate(opened.block);
    }
  }

  const pollAddress = opened.block ? `rex:${uuidOf(opened.block)}` : null;
  const record = {
    backend: 'rex',
    address,
    terminal: address,
    space: spaceName,
    tab: name,
    session: opened.session ?? null,
    window: opened.window ?? null,
    createdSpace: Boolean(opened.createdSpace),
    agentState: null,
  };

  return finishNew(
    spec,
    record,
    `opened ${address ?? '?'} in rex session ${placeOf({ space: spaceName, tab: name })}`,
    {
      get: io.get,
      screen: io.screen,
      pollMs: io.pollMs,
      timeoutMs: io.timeoutMs,
    },
    pollAddress
  );
}

export async function newCommand(argv, open, guard = spawnRefusal, { backend = null } = {}) {
  const spec = parseNew(argv);

  if (spec.like && backend) {
    checkAddresses('new', [spec.like], backend);
  }

  const blocked = guard(argv, spec.folder);

  if (blocked) {
    process.exitCode = 1;

    return spec.json ? JSON.stringify({ error: 'blocked', message: blocked }, null, 2) : blocked;
  }

  return open(spec);
}
