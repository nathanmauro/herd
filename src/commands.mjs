import {
  NotYetBuilt,
  Refusal,
  Unsupported,
  addressesOf,
  backendReport,
  checkAddresses,
  flags,
  stripHcPrefix,
} from './backend.mjs';
import {
  capabilities as herdrCapabilities,
  herdrDo,
  run,
  terminalDetail,
} from './backends/herdr.mjs';
import { capabilities as rexCapabilities } from './backends/rex.mjs';
import { forgetRows, invalidateCache, readCache, writeCache } from './cache.mjs';
import { rexCommands } from './commands-rex.mjs';
import { t3Capabilities, t3Commands } from './commands-t3.mjs';
import { ago, isAgent, isExited, rowsOf } from './fleet.mjs';
import { protectedLookup, lineageMap } from './hooks.mjs';
import { otherLiveClaudeNote, recent, search } from './history.mjs';
import { deep, focus, get, keys, last, read, type } from './inspect.mjs';
import { liveClaudeSessions } from './liveness.mjs';
import { newCommand, newOnHerdr } from './new.mjs';
import { feed, herdrWindow, list, withLastTurn } from './rows.mjs';
import { selfCommand } from './self.mjs';
import { send } from './send.mjs';
import { ambientVerify, resendCommand, sendsCommand } from './sends.mjs';
import { restoreCommand, snapshotCommand } from './snapshot.mjs';
import { t3d } from './t3.mjs';
import { ack, away, close, lastPromptOf, tidy, tidyReport } from './tidy.mjs';
import { mtimeOf, sessionOf, transcriptOf } from './transcripts/transcript.mjs';

// Commands after which the shared rows no longer describe the window.
const MUTATES = new Set([
  'send',
  'resend',
  'focus',
  'close',
  'away',
  'ack',
  'tidy',
  'restore',
  'new',
]);

async function t3(argv) {
  const { out, code } = await t3d(argv, 'herd t3');

  process.exitCode = code;

  return out;
}

// What snapshot and restore read and do; each row carries its lineage so replaced tabs drop out.
const SNAPSHOT_IO = {
  window: herdrWindow,
  rows: (window) => rowsOf(window, feed(), lineageMap()),
  isAgent,
  isExited,
  detailOf: (address) => {
    const detail = terminalDetail(address);

    return { detail, session: sessionOf(address, detail) };
  },
  act: herdrDo,
  liveElsewhere: (ids) => liveClaudeSessions(ids),
  now: () => Date.now(),
};

function stripOptionHc(argv, name) {
  const prefix = `${name}=`;
  const dash = argv.indexOf('--');

  return argv.map((a, i) => {
    if (dash >= 0 && i >= dash) {
      return a;
    }

    if (a.startsWith(prefix)) {
      return `${prefix}${stripHcPrefix(a.slice(prefix.length))}`;
    }

    if (argv[i - 1] === name) {
      return stripHcPrefix(a);
    }

    return a;
  });
}

const COMMANDS = {
  ls: list,
  get,
  last: (argv) => last(argv, sessionOf, { stripHc: true }),
  deep: (argv) => deep(argv, sessionOf, { stripHc: true }),
  read,
  keys,
  type,
  send: (argv) => send(argv, run),
  sends: (argv) => sendsCommand(argv, run),
  resend: (argv) => resendCommand(stripOptionHc(argv, '--to'), run, { backend: 'herdr' }),
  focus,
  close,
  away,
  ack,
  tidy,
  ...historyFor('herdr'),
  new: (argv) =>
    newCommand(stripOptionHc(argv, '--like'), (spec) =>
      newOnHerdr(spec, { window: herdrWindow, act: herdrDo })
    ),
  snapshot: (argv) => snapshotCommand(argv, SNAPSHOT_IO),
  restore: (argv) => restoreCommand(argv, SNAPSHOT_IO),
  t3,
};

const CAPABILITIES = {
  herdr: herdrCapabilities,
  rex: rexCapabilities,
  t3: t3Capabilities,
};

function historyFor(backend) {
  return {
    search: (argv) => search(argv, backend),
    recent: (argv) => recent(argv, backend),
  };
}

// Share the command vocabulary. Only the selected adapter can issue a terminal operation.
function commandsFor(backend) {
  const common = {
    ...historyFor(backend),
    run,
    t3,
    deep,
    flags,
    liveElsewhere: liveClaudeSessions,
  };

  switch (backend) {
    case 'herdr':
      return COMMANDS;
    case 't3':
      return t3Commands(common);
    case 'rex':
      return rexCommands({
        ...common,
        last,
        withLastTurn,
        ago,
        isAgent,
        isExited,
        rowsOf,
        sessionOf,
        transcriptOf,
        mtimeOf,
        tidyReport,
        lastPromptOf,
        otherLiveClaudeNote,
        protectedLookup,
        readCache,
        writeCache,
        invalidateCache,
      });
    default:
      throw new Refusal('Unrecognized backend', 2);
  }
}

export function listSessions(backend, argv) {
  return commandsFor(backend).ls(argv);
}

function resolveCommand(selected, name) {
  if (name === 'self') {
    return (argv) => selfCommand(argv, selected);
  }

  if (!Object.hasOwn(COMMANDS, name)) {
    throw new Refusal('unknown: herd ' + name, 2);
  }

  const command = commandsFor(selected.name)[name];

  if (command) {
    return command;
  }

  const capability = CAPABILITIES[selected.name][name] ?? '';

  if (capability.startsWith('no:')) {
    throw new Unsupported(name, selected.name, capability.slice(3).trim());
  }

  throw new NotYetBuilt(name, selected.name);
}

// A misspelled preview flag must never turn a dry run into an action.
const MANAGEMENT_FLAGS = new Map([
  ['close', ['--dry', '--working']],
  ['away', ['--dry']],
  ['tidy', ['--apply', '--auto', '--away', '--json', '--stale-days', '--every', '--settle-hours']],
  ['restore', ['--apply', '--from', '--force']],
  ['snapshot', ['--json', '--force']],
]);

function validateManagementArgs(name, argv) {
  const allowed = MANAGEMENT_FLAGS.get(name);

  if (!allowed) {
    return;
  }

  const seen = new Set();

  for (const [index, arg] of argv.entries()) {
    if (!arg.startsWith('-')) {
      continue;
    }

    if (!allowed.includes(arg) || seen.has(arg)) {
      throw new Refusal(`herd ${name}: unknown or repeated option ${arg}`, 2);
    }

    if (['--from', '--stale-days', '--every', '--settle-hours'].includes(arg)) {
      const value = argv[index + 1];

      if (!value || value.startsWith('-')) {
        throw new Refusal(`herd ${name}: ${arg} needs a value`, 2);
      }
    }

    seen.add(arg);
  }
}

export async function execute(selected) {
  const [first, ...rest] = selected.argv;
  const implicitList = first === undefined || first.startsWith('--');
  const name = implicitList ? 'ls' : first;
  const argv = implicitList ? selected.argv : rest;

  if (name === 'backend') {
    return backendReport(selected, CAPABILITIES);
  }

  validateManagementArgs(name, argv);
  checkAddresses(name, addressesOf(name, argv), selected.name);
  const command = resolveCommand(selected, name);
  const result = await command(argv);

  if (MUTATES.has(name)) {
    forgetRows(selected.name);
  }

  if (name !== 'sends' && !process.env.HERD_NO_VERIFY) {
    ambientVerify(run);
  }

  return result;
}
