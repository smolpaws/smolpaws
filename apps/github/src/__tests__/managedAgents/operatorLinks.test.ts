import assert from 'node:assert/strict';
import test from 'node:test';
import { defangCommands } from '../../managedAgents/operator';

const quiet = '@\u200b';
for (const link of [
  'https://example.org/@claude?q=@codex#@SmolPaws',
  '<https://example.org/?owner=@codex>',
  '[run log](../logs/(group)/@codex)',
  '![diagram](<assets/@claude diagram.png>)',
  '[log][r]\r\n\r\n[r]: /logs?owner=@codex',
]) {
  test(`preserves link destination: ${link}`, () => {
    const input = `🐾 @claude, ${link}\r\n\r\n@smolpaws codex`;
    const expected = `🐾 ${quiet}claude, ${link}\r\n\r\n${quiet}smolpaws codex`;
    assert.equal(defangCommands(input), expected);
    assert.equal(defangCommands(expected), expected);
  });
}

test('defangs visible mentions even in quotes and link labels, but not the destination', () => {
  assert.equal(defangCommands('> [@codex](/@codex) and @claude'), `> [${quiet}codex](/@codex) and ${quiet}claude`);
});
