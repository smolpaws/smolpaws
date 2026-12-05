import assert from "node:assert/strict";
import test from "node:test";
import {
  isPlainSmolpawsMention,
  isRouterCommandPresent,
  parseRouterCommands,
} from "../../managedAgents/mentions.js";
import type { ParsedCommand } from "../../managedAgents/types.js";

type Case = { name: string; body: string; expected: ParsedCommand[] };

const codex = (text: string): ParsedCommand => ({ provider: "codex", text });
const claude = (text: string): ParsedCommand => ({ provider: "claude", text });

const cases: Case[] = [
  // basic
  { name: "simple codex", body: "@smolpaws codex review this change", expected: [codex("review this change")] },
  { name: "simple claude", body: "@smolpaws claude explain replay", expected: [claude("explain replay")] },
  { name: "case-insensitive handle and provider", body: "@SmolPaws Claude look here", expected: [claude("look here")] },
  { name: "upper-case everything", body: "@SMOLPAWS CODEX GO", expected: [codex("GO")] },
  { name: "mid-sentence", body: "Hey @smolpaws codex check the cleanup path", expected: [codex("check the cleanup path")] },
  { name: "after punctuation (", body: "(@smolpaws codex check it)", expected: [codex("check it)")] },
  { name: "colon after handle", body: "@smolpaws: codex check", expected: [codex("check")] },
  { name: "colon after provider stripped", body: "@smolpaws codex: check", expected: [codex("check")] },
  { name: "bold around token", body: "**@smolpaws codex** review", expected: [codex("review")] },
  { name: "newline between handle and provider", body: "@smolpaws\ncodex review", expected: [codex("review")] },
  { name: "nbsp separator", body: "@smolpaws codex review", expected: [codex("review")] },
  { name: "tab separator", body: "@smolpaws\tclaude review", expected: [claude("review")] },
  // boundaries
  { name: "hyphenated handle", body: "@smolpaws-example codex review", expected: [] },
  { name: "prefixed by letters", body: "foo@smolpaws codex review", expected: [] },
  { name: "email address", body: "mail email@smolpaws.com codex", expected: [] },
  { name: "handle followed by dot word", body: "@smolpaws.com codex", expected: [] },
  { name: "handle followed by digit", body: "@smolpaws2 codex x", expected: [] },
  { name: "provider prefix only", body: "@smolpaws codexy do it", expected: [] },
  { name: "provider with hyphen suffix", body: "@smolpaws claude-code do it", expected: [] },
  { name: "provider not next word", body: "@smolpaws please codex review", expected: [] },
  { name: "unicode letter before handle", body: "é@smolpaws codex x", expected: [] },
  { name: "slash before handle", body: "path/@smolpaws codex x", expected: [] },
  { name: "double at", body: "@@smolpaws codex x", expected: [] },
  { name: "blank line between handle and provider", body: "@smolpaws\n\ncodex review", expected: [] },
  { name: "fullwidth at sign", body: "＠smolpaws codex x", expected: [] },
  // code and quotes
  { name: "inline code", body: "use `@smolpaws codex review` to ask", expected: [] },
  { name: "double-backtick inline code", body: "``@smolpaws codex ` x``", expected: [] },
  { name: "backtick fence", body: "```\n@smolpaws codex review\n```", expected: [] },
  { name: "tilde fence", body: "~~~md\n@smolpaws claude review\n~~~", expected: [] },
  { name: "unclosed fence runs to end", body: "```\n@smolpaws codex review", expected: [] },
  { name: "indented code block", body: "Example:\n\n    @smolpaws codex review", expected: [] },
  { name: "blockquote", body: "> @smolpaws codex review", expected: [] },
  { name: "nested blockquote", body: "> > @smolpaws codex review", expected: [] },
  { name: "blockquote lazy continuation", body: "> quoted text\n@smolpaws codex review", expected: [] },
  { name: "after quote with blank line", body: "> quoted\n\n@smolpaws codex review", expected: [codex("review")] },
  { name: "html comment", body: "<!-- @smolpaws codex review -->", expected: [] },
  { name: "multiline html comment", body: "<!--\n@smolpaws codex review\n-->\nhi", expected: [] },
  // URLs
  { name: "link destination", body: "[docs](https://example.com/@smolpaws codex)", expected: [] },
  { name: "bare github url", body: "see https://github.com/@smolpaws codex", expected: [] },
  { name: "autolink", body: "<https://x.test/@smolpaws> codex", expected: [] },
  { name: "mention inside link text counts", body: "[@smolpaws codex review](https://example.com)", expected: [codex("review](https://example.com)")] },
  { name: "reference definition", body: "[x]: https://e.com/ @smolpaws codex", expected: [] },
  // lists
  { name: "list item", body: "- @smolpaws codex review", expected: [codex("review")] },
  { name: "nested list item", body: "- first\n  - @smolpaws claude review nested", expected: [claude("review nested")] },
  { name: "ordered list continuation is not code", body: "1. first\n\n    @smolpaws codex review", expected: [codex("review")] },
  { name: "list code block", body: "- item\n\n      @smolpaws codex review", expected: [] },
  // paragraphs and text
  { name: "text stops at paragraph", body: "@smolpaws codex review this\nplease\n\nUnrelated note", expected: [codex("review this\nplease")] },
  { name: "empty paragraph falls back to rest of comment", body: "@smolpaws codex\n\nReview the cleanup.\n\nThanks", expected: [codex("Review the cleanup.\n\nThanks")] },
  { name: "empty everywhere", body: "@smolpaws codex", expected: [codex("")] },
  { name: "CRLF", body: "@smolpaws codex review\r\nthis\r\n\r\nbye", expected: [codex("review\nthis")] },
  { name: "unicode text", body: "@smolpaws claude 日本語のレビュー 🐾", expected: [claude("日本語のレビュー 🐾")] },
  { name: "command text keeps inline code", body: "@smolpaws codex check `foo()`", expected: [codex("check `foo()`")] },
  { name: "command text includes code after it", body: "@smolpaws codex explain:\n```\nerr\n```", expected: [codex("explain:\n```\nerr\n```")] },
  { name: "html comment stripped from text", body: "@smolpaws codex review <!-- hidden -->", expected: [codex("review")] },
  // multiple
  { name: "two providers two paragraphs", body: "@smolpaws codex A\n\n@smolpaws claude B", expected: [codex("A"), claude("B")] },
  { name: "two providers same paragraph", body: "@smolpaws codex A then @smolpaws claude B", expected: [codex("A then"), claude("B")] },
  { name: "shared command text", body: "@smolpaws codex and @smolpaws claude: compare X", expected: [codex("compare X"), claude("compare X")] },
  { name: "stacked commands share text", body: "@smolpaws codex\n@smolpaws claude\n\nreview the PR", expected: [codex("review the PR"), claude("review the PR")] },
  { name: "repeated provider first wins", body: "@smolpaws codex first\n\n@smolpaws codex second", expected: [codex("first")] },
  { name: "real command next to quoted one", body: "> @smolpaws claude old\n\n@smolpaws codex new", expected: [codex("new")] },
  { name: "real command next to code", body: "`@smolpaws claude x`\n\n@smolpaws codex y", expected: [codex("y")] },
  { name: "plain mention only", body: "@smolpaws please summarize", expected: [] },
  { name: "empty body", body: "", expected: [] },
];

for (const c of cases) {
  test(`parseRouterCommands: ${c.name}`, () => {
    assert.deepEqual(parseRouterCommands(c.body), c.expected);
  });
}

test("custom agent login", () => {
  assert.deepEqual(parseRouterCommands("@otherbot codex hi", "otherbot"), [codex("hi")]);
  assert.deepEqual(parseRouterCommands("@smolpaws codex hi", "otherbot"), []);
});

test("isRouterCommandPresent", () => {
  assert.equal(isRouterCommandPresent("@smolpaws codex x", "codex"), true);
  assert.equal(isRouterCommandPresent("@smolpaws codex x", "claude"), false);
  assert.equal(isRouterCommandPresent("`@smolpaws codex x`", "codex"), false);
});

test("isPlainSmolpawsMention", () => {
  assert.equal(isPlainSmolpawsMention("@smolpaws please look"), true);
  assert.equal(isPlainSmolpawsMention("Hi @SmolPaws"), true);
  assert.equal(isPlainSmolpawsMention("@smolpaws codex review"), false);
  assert.equal(isPlainSmolpawsMention("@smolpaws codex review. Also @smolpaws hi"), false, "a body with a router command is consumed by the router");
  assert.equal(isPlainSmolpawsMention("`@smolpaws` hi"), false);
  assert.equal(isPlainSmolpawsMention("> @smolpaws hi"), false);
  assert.equal(isPlainSmolpawsMention("@smolpaws-example hi"), false);
  assert.equal(isPlainSmolpawsMention(""), false);
});
