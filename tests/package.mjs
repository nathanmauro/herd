// Exercise the same files, executable link and module paths a new user gets.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'herd-install-'));
const home = join(scratch, 'home');
const prefix = join(scratch, 'project');
const env = {
  HOME: home,
  PATH: process.env.PATH,
  TMPDIR: scratch,
  npm_config_cache: join(scratch, 'cache'),
  npm_config_offline: 'true',
  npm_config_ignore_scripts: 'true',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
};

function pack() {
  const args = ['pack', '--json', '--pack-destination', scratch];
  const [archive] = JSON.parse(execFileSync('npm', args, { cwd: repo, env, encoding: 'utf8' }));
  const shipped = archive.files.map(({ path }) => path);
  const sources = readdirSync(join(repo, 'src'), { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name).slice(repo.length));

  for (const path of sources) {
    assert.match(
      path,
      /^src\/(?:(?:backends|transcripts)\/)?[\w-]+\.mjs$|^src\/(?:backends\/procargs\.py|help\.txt)$/
    );
  }

  const docs = ['CONTRIBUTING.md', 'README.md', 'docs/cli.md', 'docs/herd.svg'];

  assert.deepEqual(shipped.sort(), ['LICENSE', 'package.json', ...docs, ...sources].sort());
  assert.equal(archive.name, manifest.name);
  assert.equal(archive.version, manifest.version);

  return join(scratch, archive.filename);
}

function run(args, expected = 0) {
  const bin = join(prefix, 'node_modules/.bin/herd');
  const result = spawnSync(bin, args, { cwd: home, env, encoding: 'utf8' });

  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr || result.stdout);
  assert.equal(result.stderr, '');

  return result.stdout.trim();
}

try {
  mkdirSync(home);
  mkdirSync(prefix);

  const tarball = pack();
  const args = ['install', '--prefix', prefix, '--no-package-lock', tarball];

  execFileSync('npm', args, { cwd: scratch, env });
  assert.equal(run(['--version']), manifest.version);
  assert.match(run(['--help']), /herd overview/);
  const readme = readFileSync(join(repo, 'README.md'), 'utf8');
  const output = run(['demo']);

  assert.match(output, /needs you/);
  assert.ok(readme.includes(output), 'README must show the actual demo');

  const report = JSON.parse(run(['demo', '--json']));

  assert.equal(report.demo, true);
  assert.deepEqual(
    report.sources.map((s) => s.backend),
    ['rex', 'herdr', 't3']
  );

  for (const backend of ['rex', 'herdr', 't3']) {
    assert.ok(run(['--backend', backend, 'backend']).includes(backend));
  }

  assert.match(run(['--backend', 'rex', 'read', 't14'], 6), /herdr address/);
  assert.deepEqual(readdirSync(home), []);
  console.log('Verified package contents, offline install, demo and adapter dispatch.');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
