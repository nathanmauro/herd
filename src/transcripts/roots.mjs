// A root's directory name identifies its agent. Keep the legacy environment variable for
// clients that already share transcript roots with Herdr.
export const DEFAULT_TRANSCRIPT_ROOTS = ['~/.claude', '~/.codex', '~/.gemini'];
export const ROOTS_ENV = 'HERD_TRANSCRIPT_ROOTS';

const trimmed = (path) => String(path).replace(/\/+$/, '');
const nameOf = (path) => trimmed(path).split('/').pop() ?? '';

export function expandHome(path, home) {
  const text = String(path ?? '');

  if (text === '~') {
    return home;
  }

  return text.startsWith('~/') ? `${home}${text.slice(1)}` : text;
}

export function rootKind(path) {
  const name = nameOf(path).replace(/^\./, '');

  if (name.startsWith('codex')) {
    return 'codex';
  }

  if (name.startsWith('gemini')) {
    return 'antigravity';
  }

  return 'claude';
}

// A list of folder strings, or null when `value` is not one.
export function rootList(value) {
  if (!Array.isArray(value)) {
    return null;
  }

  const list = value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());

  return list.length ? list : null;
}

// Resolve a configured root list, falling back to the standard agent directories.
export function transcriptRootsFrom(env, home) {
  let list = null;

  try {
    list = rootList(JSON.parse(env?.[ROOTS_ENV] ?? env?.SHEAF_TRANSCRIPT_ROOTS ?? 'null'));
  } catch {
    list = null;
  }

  return (list ?? DEFAULT_TRANSCRIPT_ROOTS).map((r) => trimmed(expandHome(r, home)));
}

// { claude, codex, antigravity }: each a list of folders. Antigravity keeps a CLI and a desktop
// home inside each Gemini root.
export function rootsByKind(roots) {
  const out = { claude: [], codex: [], antigravity: [] };

  for (const root of roots) {
    const kind = rootKind(root);

    if (kind === 'antigravity') {
      out.antigravity.push(`${root}/antigravity-cli`, `${root}/antigravity`);
    } else {
      out[kind].push(root);
    }
  }

  return out;
}

export const sameRoots = (a, b) => JSON.stringify(a) === JSON.stringify(b);
