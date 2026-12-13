import { execFileSync } from 'node:child_process';
import { EXIT, Refusal, stripHcPrefix } from './backend.mjs';
import * as herdr from './backends/herdr.mjs';
import * as rexMod from './backends/rex.mjs';

function parentPidOf(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const parsed = Number.parseInt(out, 10);

    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Caller PID ancestry from `startPid` up toward PID 1 (PID 1 excluded). */
export function ancestorsOf(startPid, parentOf = parentPidOf) {
  const seen = new Set();
  let cur = startPid;

  for (let hop = 0; hop < 128 && Number.isInteger(cur) && cur > 1 && !seen.has(cur); hop++) {
    seen.add(cur);
    cur = parentOf(cur);
  }

  return seen;
}

const cleanPids = (list) => [...new Set(list.filter((p) => Number.isInteger(p) && p > 1))];

function defaultHerdrPids(termId) {
  const clean = stripHcPrefix(termId);
  const res = herdr.getTerminal(clean, 5000);

  if (!res.ok) {
    return { ok: false, gone: true };
  }

  return {
    ok: true,
    address: res.detail.address || clean,
    pids: cleanPids([res.detail.pid, res.detail.foreground?.pid]),
  };
}

async function defaultRexPids(blockId) {
  if (typeof rexMod.rexBlockPids === 'function') {
    return rexMod.rexBlockPids(blockId);
  }

  const wanted = String(blockId)
    .replace(/^rex:/i, '')
    .replace(/^block:/i, '')
    .toLowerCase();
  const window = await rexMod.rexWindow();

  for (const space of window.spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      for (const t of tab.terminals ?? []) {
        const uuid = String(t.pane ?? '')
          .replace(/^block:/i, '')
          .toLowerCase();

        if (uuid === wanted || (wanted.length >= 8 && uuid.startsWith(wanted))) {
          return {
            ok: true,
            address: t.terminal,
            pids: cleanPids([t.child?.pid, t.process?.pid]),
          };
        }
      }
    }
  }

  return { ok: false, gone: true };
}

const SELF_IO = {
  env: () => process.env,
  startPid: () => process.ppid,
  parentOf: parentPidOf,
  herdrPids: defaultHerdrPids,
  rexPids: defaultRexPids,
  stderr: (msg) => process.stderr.write(msg),
};

/**
 * `herd self [--json]`: verify caller's owning pane via `HC_TERMINAL_ID` / `REX_BLOCK` and
 * caller PID ancestry. Never falls through when a claimed backend is unreachable (exit 5).
 */
export async function selfCommand(
  argv,
  selected = { name: 'herdr', how: 'default' },
  io = SELF_IO
) {
  const bad = argv.filter((a) => a !== '--json');

  if (bad.length) {
    throw new Refusal('usage: herd self [--json]', 2);
  }

  const jsonOut = argv.includes('--json');
  const env = typeof io.env === 'function' ? io.env() : io.env;
  const hcId = env?.HC_TERMINAL_ID?.trim() || null;
  const rexId = env?.REX_BLOCK?.trim() || null;
  const err = io.stderr ?? ((msg) => process.stderr.write(msg));

  if (!hcId && !rexId) {
    err('herd self: neither HC_TERMINAL_ID nor REX_BLOCK is set\n');
    process.exitCode = 1;

    return null;
  }

  // Probe every claimed backend first so an unreachable backend fails with exit 5 rather than
  // silently falling through to the other env var.
  const hcInfo = hcId ? await io.herdrPids(hcId) : null;
  const rexInfo = rexId ? await io.rexPids(rexId) : null;
  const ancestors = ancestorsOf(io.startPid(), io.parentOf ?? parentPidOf);
  const hcPid = hcInfo?.ok ? (hcInfo.pids.find((p) => ancestors.has(p)) ?? null) : null;
  const rexPid = rexInfo?.ok ? (rexInfo.pids.find((p) => ancestors.has(p)) ?? null) : null;

  if (hcPid !== null && rexPid !== null) {
    err(
      `herd self: ambiguous; both HC_TERMINAL_ID (${hcId}) and REX_BLOCK (${rexId}) are ancestors\n`
    );
    process.exitCode = 1;

    return null;
  }

  if (hcPid === null && rexPid === null) {
    const claimed = [
      hcId ? `HC_TERMINAL_ID=${hcId}` : null,
      rexId ? `REX_BLOCK=${rexId}` : null,
    ].filter(Boolean);

    err(`herd self: claimed pane does not match caller PID ancestry (${claimed.join(', ')})\n`);
    process.exitCode = 1;

    return null;
  }

  const winner =
    hcPid !== null
      ? { backend: 'herdr', address: hcInfo.address, pid: hcPid }
      : { backend: 'rex', address: rexInfo.address, pid: rexPid };

  if (selected?.how === '--backend' && selected.name !== winner.backend) {
    throw new Refusal(
      `herd self: this pane belongs to ${winner.backend} (${winner.address}), not ${selected.name}`,
      EXIT.wrongBackend
    );
  }

  return jsonOut ? JSON.stringify(winner) : winner.address;
}
