const REX_KEY_ALIASES = Object.freeze({
  down: '[ArrowDown]',
  up: '[ArrowUp]',
  left: '[ArrowLeft]',
  right: '[ArrowRight]',
  escape: 'esc',
  return: 'enter',
  cr: 'enter',
  bs: 'backspace',
  del: 'delete',
});

const HERDR_KEY_ALIASES = Object.freeze({
  escape: 'esc',
  return: 'enter',
  cr: 'enter',
  bs: 'backspace',
  '[arrowdown]': 'down',
  '[arrowup]': 'up',
  '[arrowleft]': 'left',
  '[arrowright]': 'right',
});

// Preserve literal keys, including case and names like "constructor".
export function normalizeKey(key, backend = 'rex') {
  const raw = String(key ?? '');
  const lower = raw.toLowerCase();
  const aliases = backend === 'herdr' ? HERDR_KEY_ALIASES : REX_KEY_ALIASES;

  return Object.hasOwn(aliases, lower) ? aliases[lower] : raw;
}

export function normalizeHerdrKey(key) {
  return normalizeKey(key, 'herdr');
}
