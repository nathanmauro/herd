// Only these tools are used by the transcript readers.
import { execFile, execFileSync, spawn } from 'node:child_process';
const PROGRAM_NAMES = new Set(['hc', 'sh', 'rg', 'sqlite3', 'node']);

const missing = new Set();

function known(name) {
  if (!PROGRAM_NAMES.has(name)) {
    throw new Error(`${name} is not a transcript reader`);
  }
}

const notInstalled = (name) =>
  Object.assign(new Error(`${name} is not installed`), { code: 'ENOENT' });

function noted(name, error) {
  if (error?.code === 'ENOENT') {
    missing.add(name);
  }

  return error;
}

// False once a start of `name` found nothing to run.
export function has(name) {
  known(name);

  return !missing.has(name);
}

// node itself, for a feed that runs itself: always there.
const fileOf = (name) => (name === 'node' ? process.execPath : name);

// stdout of a program that ran to the end, or null when it is missing, failed or timed out.
export function runSync(name, args, options = {}) {
  known(name);

  try {
    return runSyncOrThrow(name, args, { encoding: 'utf8', ...options });
  } catch {
    return null;
  }
}

// stdout as execFileSync gives it: throws when the program fails, and when it is missing.
export function runSyncOrThrow(name, args, options = {}) {
  if (!has(name)) {
    throw notInstalled(name);
  }

  try {
    return execFileSync(fileOf(name), args, options);
  } catch (error) {
    throw noted(name, error);
  }
}

// execFile with a callback; a missing program calls back with an error and no output.
export function runAsync(name, args, options, done) {
  if (!has(name)) {
    queueMicrotask(() => done(notInstalled(name), ''));

    return null;
  }

  return execFile(fileOf(name), args, options, (error, stdout, stderr) =>
    done(noted(name, error), stdout, stderr)
  );
}

// A child process whose output streams, or null when the program is known missing. A first
// start that finds nothing emits 'error' (ENOENT) and closes, as any failed spawn does.
export function stream(name, args, options = {}) {
  if (!has(name)) {
    return null;
  }

  const child = spawn(fileOf(name), args, options);

  child.on('error', (error) => noted(name, error));

  return child;
}
