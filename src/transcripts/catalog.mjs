import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CACHE_DIR } from '../cache.mjs';
import { claudeRoots } from './transcript.mjs';

export const CACHE = join(CACHE_DIR, 'search');
export const INDEX = join(CACHE, 'sessions.json');
export const CLAUDE_PROJECTS = claudeRoots().map((root) => join(root, 'projects'));

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJsonAtomic(path, value) {
  mkdirSync(CACHE, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;

  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}
