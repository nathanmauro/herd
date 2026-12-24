#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { EXIT, Refusal, selectBackend } from './backend.mjs';
import { demo, formatOverview, overview } from './overview.mjs';
import { say } from './print.mjs';

function readAsset(path) {
  return readFileSync(new URL(path, import.meta.url), 'utf8').trimEnd();
}

function printOverview(report, args) {
  const color = process.stdout.isTTY && !('NO_COLOR' in process.env) && process.env.TERM !== 'dumb';
  const json = args.includes('--json');
  const output = json
    ? JSON.stringify(report, null, 2)
    : formatOverview(report, color, process.stdout.columns);

  console.log(output);

  if (report.sources.some((source) => source.error)) {
    process.exitCode = EXIT.down;
  }
}

async function main(argv) {
  const [action, ...args] = argv;

  // Demo, help and version run without loading any backend or reading user configuration.
  switch (action) {
    case '-h':
    case '--help':
    case 'help':
      return console.log(readAsset('./help.txt'));
    case '-v':
    case '--version':
      return console.log(JSON.parse(readAsset('../package.json')).version);
    case 'demo':
      if (args.some((arg) => arg !== '--json')) {
        throw new Refusal('usage: herd demo [--json]', 2);
      }

      return printOverview(demo(), args);

    case 'overview': {
      const { listSessions } = await import('./commands.mjs');

      return printOverview(await overview(args, listSessions), args);
    }
  }

  const selected = selectBackend(argv);

  const [command, ...options] = selected.argv;
  const help = (arg) => arg === '--help' || arg === '-h';
  const carriesText = ['type', 'send', 'resend', 'search', 't3', 'new'].includes(command);
  const showHelp = carriesText ? help(options[0]) : options.some(help);

  if (help(command) || showHelp) {
    return console.log(readAsset('./help.txt'));
  }

  const { execute } = await import('./commands.mjs');
  const result = await execute(selected);

  if (result !== null && result !== undefined) {
    say(result, selected.argv);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  // Callers use the same output channel for refusals and results, distinguished by exit code.
  if (error instanceof Refusal) {
    say(error.message);
    process.exitCode = error.code;
  } else {
    const detail = error.stderr?.toString().trim() || error.message;

    say('herd failed: ' + detail);
    process.exitCode = 1;
  }
}
