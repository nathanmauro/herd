import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptOf, matcherOf, parseQuery } from '../src/transcripts/search-shape.mjs';
import { replayHome, runHerd } from './fixtures/replay-env.mjs';

test('search returns only the first matching line and honors smart case', () => {
  const answer = 'First line\nCopper moon\nSecond moon';

  assert.equal(excerptOf(answer, matcherOf(parseQuery('copper'))), 'Copper moon');
  assert.equal(excerptOf(answer, matcherOf(parseQuery('MOON'))), null);
  assert.equal(excerptOf(answer, matcherOf(parseQuery('/M[o]+n/'))), null);
  assert.equal(excerptOf(answer, matcherOf(parseQuery('/m[o]+n/'))), 'Copper moon');
});

test('an excerpt keeps the match in view and strips terminal controls', () => {
  const line = 'x'.repeat(900) + '\u001b[2Jorbit' + 'x'.repeat(400);
  const excerpt = excerptOf(line, matcherOf(parseQuery('orbit')));

  assert.equal(excerpt.length, 240);
  assert.match(excerpt, /orbit/);
  assert.doesNotMatch(excerpt, /\u001b/);
});

test('real ripgrep search stops at eight distinct conversations in a custom root', (t) => {
  const env = replayHome(t);
  const root = join(env.home, '.claude-staging');
  const folder = join(root, 'projects', '-atlas');

  mkdirSync(folder, { recursive: true });

  for (let n = 0; n < 10; n++) {
    const id = 'abcd000' + n + '-1234-4123-8123-000000000000';
    const row = {
      parentUuid: null,
      type: 'user',
      sessionId: id,
      timestamp: '2025-04-02T12:00:00Z',
      message: { role: 'user', content: 'copper moon ' + n },
    };

    writeFileSync(join(folder, id + '.jsonl'), (JSON.stringify(row) + '\n').repeat(3));
  }

  const result = runHerd(
    env,
    ['search', 'copper moon'],
    { calls: [] },
    {
      HERD_TRANSCRIPT_ROOTS: JSON.stringify([root]),
    }
  );

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const hits = result.stdout.match(/human: copper moon \d/g) ?? [];

  assert.equal(hits.length, 8);
  assert.equal(new Set(hits).size, 8);
  assert.deepEqual(result.calls, []);
});
