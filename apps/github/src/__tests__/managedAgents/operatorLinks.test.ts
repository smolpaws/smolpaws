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

test('silences a mention in footnote text but preserves its link destination', () => {
  const input = 'See[^1].\n\n[^1]: @claude\n    [log](/@codex)';
  assert.equal(defangCommands(input), `See[^1].\n\n[^1]: ${quiet}claude\n    [log](/@codex)`);
});

test('a table cell boundary ends a would-be link, but a link within a cell stays intact', () => {
  const header = '| a | b |\n|---|---|\n';
  const input = header + '| [x](/p|@claude) |\n| [log](/@codex) | ping @smolpaws |';
  assert.equal(defangCommands(input), header + `| [x](/p|${quiet}claude) |\n| [log](/@codex) | ping ${quiet}smolpaws |`);
});
