import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseUserStep } from '../src/transcripts/antigravity.mjs';
import { textOf } from '../src/transcripts/search-shape.mjs';

const step = (content) => ({ step_index: 1, type: 'USER_INPUT', content });

test('an Antigravity prompt is read without its tags and outer blanks', () => {
  const content = '<USER_REQUEST>\n  fix the  clock \n</USER_REQUEST>\n<META>x</META>';

  assert.deepEqual(textOf(step(content), 'human'), ['fix the  clock']);
  assert.equal(parseUserStep(content).text, 'fix the  clock');

  const talker = '<talker_agent_context>\n[1] user: "go on"\n</talker_agent_context>';
  const spoken = `<USER_REQUEST>\n${talker}\n</USER_REQUEST>`;

  assert.deepEqual(textOf(step(spoken), 'human'), ['[1] user: "go on"']);
  assert.equal(parseUserStep(spoken).text, 'go on');
});

// 200,000 spaces took over 20 seconds before; the limit leaves room for a slow machine.
test('a long run of spaces in an Antigravity prompt is read quickly', () => {
  const gap = ' '.repeat(200_000);
  const model = `changed setting \`Model Selection\` from x${' to a'.repeat(40_000)}`;
  const inputs = [
    `<USER_REQUEST>a${gap}b</USER_REQUEST>`,
    `<talker_agent_context>a${gap}b</talker_agent_context>`,
    model,
  ];

  for (const content of inputs) {
    const started = performance.now();

    textOf(step(content), 'human');
    parseUserStep(content);

    const took = performance.now() - started;

    assert.ok(took < 1000, `${content.slice(0, 24)}: ${Math.round(took)} ms`);
  }
});
