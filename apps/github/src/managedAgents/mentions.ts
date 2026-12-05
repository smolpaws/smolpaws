// Mention parsing for the hosted router: find real `@smolpaws codex|claude`
// command tokens in authored Markdown. Code (fenced, indented, inline),
// blockquotes, HTML comments, link reference definitions and URL destinations
// never count. See "Authorization and mention parsing" in the plan.

import type { ParsedCommand, Provider } from "./types.js";

const PROVIDER_WORD = /^[,:]?(?:[^\S\n]+\n?|\n)[^\S\n]*(codex|claude)(?![\p{L}\p{N}_-])/iu;
const CONNECTIVE_ONLY = /^[\s,;:&+/*_~-]*(?:(?:and|or|plus|&)[\s,;:&+/*_~-]*)?$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeNewlines(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n");
}

/** Replace [start, end) with spaces, keeping newlines so offsets and lines stay aligned. */
function maskRange(chars: string[], start: number, end: number): void {
  for (let i = Math.max(0, start); i < Math.min(end, chars.length); i += 1) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

function leadingIndent(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

const LIST_ITEM = /^(\s*)([-+*]|\d{1,9}[.)])([ \t]+|$)/;
const BLOCK_START = /^\s*(?:[-+*]\s|\d{1,9}[.)]\s|#{1,6}\s|`{3,}|~{3,}|<|(?:[-*_]\s*){3,}$)/;

interface MaskResult {
  /** Same length as the input; non-prose characters replaced by spaces. */
  masked: string;
  /** Offsets of blank lines that are outside fenced code (paragraph breaks). */
  paragraphBreaks: number[];
}

/**
 * Mask everything that is not authored prose. Exported for tests.
 * The input must already have normalized newlines.
 */
export function maskMarkdown(text: string): MaskResult {
  // Work in UTF-16 units so offsets line up with String.prototype.slice.
  const out = text.split("");
  const paragraphBreaks: number[] = [];

  // ---- line pass: fences, indented code, blockquotes (+ lazy lines), ref defs
  const lines = text.split("\n");
  let offset = 0;
  let fence: { char: string; len: number } | null = null;
  let prevBlank = true;
  let prevIndentedCode = false;
  let inQuote = false;
  let listIndent: number | null = null;

  for (const line of lines) {
    const start = offset;
    const end = offset + line.length;
    offset = end + 1;

    if (fence) {
      maskRange(out, start, end);
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
      continue;
    }

    if (/^\s*$/.test(line)) {
      paragraphBreaks.push(start);
      prevBlank = true;
      inQuote = false;
      continue;
    }

    const indent = leadingIndent(line);
    if (listIndent !== null && prevBlank && indent < listIndent && !LIST_ITEM.test(line)) {
      listIndent = null;
    }
    const effIndent = listIndent !== null && indent >= listIndent ? indent - listIndent : indent;

    const fenceOpen = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (
      fenceOpen &&
      effIndent <= 3 &&
      !(fenceOpen[1][0] === "`" && fenceOpen[2].includes("`"))
    ) {
      maskRange(out, start, end);
      fence = { char: fenceOpen[1][0], len: fenceOpen[1].length };
      prevBlank = false;
      prevIndentedCode = false;
      inQuote = false;
      continue;
    }

    if (effIndent <= 3 && /^\s*>/.test(line)) {
      maskRange(out, start, end);
      inQuote = true;
      prevBlank = false;
      prevIndentedCode = false;
      continue;
    }

    if (inQuote && !prevBlank && !BLOCK_START.test(line)) {
      // CommonMark lazy continuation: still part of the quoted paragraph.
      maskRange(out, start, end);
      continue;
    }
    inQuote = false;

    if (effIndent >= 4 && (prevBlank || prevIndentedCode)) {
      maskRange(out, start, end);
      prevIndentedCode = true;
      prevBlank = false;
      continue;
    }

    const listItem = line.match(LIST_ITEM);
    if (listItem) {
      const markerIndent = leadingIndent(listItem[1]);
      const gap = listItem[3].length === 0 ? 1 : Math.min(leadingIndent(listItem[3]) || 1, 4);
      listIndent = markerIndent + listItem[2].length + gap;
    }

    if (effIndent <= 3 && /^\s*\[[^\]\n]+\]:\s*\S/.test(line)) {
      maskRange(out, start, end);
    }

    prevBlank = false;
    prevIndentedCode = false;
  }

  let masked = out.join("");

  // ---- HTML comments (unclosed comments run to the end, like CommonMark)
  masked = masked.replace(/<!--[\s\S]*?(?:-->|$)/g, (m) => m.replace(/[^\n]/g, " "));

  // ---- inline code spans (a run of N backticks closes with exactly N)
  {
    const arr = masked.split("");
    let i = 0;
    while (i < arr.length) {
      if (arr[i] !== "`") {
        i += 1;
        continue;
      }
      let n = 0;
      while (arr[i + n] === "`") n += 1;
      let j = i + n;
      let closeAt = -1;
      while (j < arr.length) {
        if (arr[j] === "\n" && /^\n[^\S\n]*\n/.test(masked.slice(j, j + 64))) break;
        if (arr[j] === "`") {
          let m = 0;
          while (arr[j + m] === "`") m += 1;
          if (m === n) {
            closeAt = j + m;
            break;
          }
          j += m;
          continue;
        }
        j += 1;
      }
      if (closeAt >= 0) {
        maskRange(arr, i, closeAt);
        i = closeAt;
      } else {
        i += n;
      }
    }
    masked = arr.join("");
  }

  const blank = (m: string) => m.replace(/[^\n]/g, " ");

  // ---- autolinks <https://...>, <mailto:...>, <user@host>
  masked = masked.replace(/<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>]+)>/gi, blank);

  // ---- inline link / image destinations: mask "(...)" after "]"
  {
    const arr = masked.split("");
    let idx = masked.indexOf("](");
    while (idx >= 0) {
      const open = idx + 1;
      let depth = 0;
      let k = open;
      for (; k < arr.length; k += 1) {
        const ch = arr[k];
        if (ch === "\n" && arr[k + 1] === "\n") break;
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      maskRange(arr, open, Math.min(k + 1, arr.length));
      idx = masked.indexOf("](", k);
    }
    masked = arr.join("");
  }

  // ---- bare URLs (GitHub autolinks these; their paths are not mentions)
  masked = masked.replace(/\b(?:https?:\/\/|www\.)[^\s<>]*/gi, blank);

  return { masked, paragraphBreaks };
}

interface Token {
  start: number;
  /** Offset just past the handle. */
  handleEnd: number;
  provider: Provider | null;
  /** Offset just past the provider word (router commands only). */
  commandEnd: number;
}

function findTokens(text: string, agentLogin: string): { tokens: Token[]; paragraphBreaks: number[] } {
  const { masked, paragraphBreaks } = maskMarkdown(text);
  const handle = new RegExp(
    `(?<![\\p{L}\\p{N}_\\-/.@])@${escapeRegExp(agentLogin)}(?![\\p{L}\\p{N}-])`,
    "giu",
  );
  const tokens: Token[] = [];
  for (const match of masked.matchAll(handle)) {
    const start = match.index ?? 0;
    const handleEnd = start + match[0].length;
    const rest = masked.slice(handleEnd, handleEnd + 64);
    const word = rest.match(PROVIDER_WORD);
    if (word) {
      tokens.push({
        start,
        handleEnd,
        provider: word[1].toLowerCase() as Provider,
        commandEnd: handleEnd + word[0].length,
      });
    } else {
      tokens.push({ start, handleEnd, provider: null, commandEnd: handleEnd });
    }
  }
  return { tokens, paragraphBreaks };
}

function cleanCommandText(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .trim()
    .replace(/^[\s:,;\-–—*_~]+/, "")
    .trim();
}

/**
 * Parse router commands (`@smolpaws codex …`, `@smolpaws claude …`) from authored Markdown.
 * One ParsedCommand per provider (the first occurrence wins), in order of appearance.
 */
export function parseRouterCommands(markdown: string, agentLogin = "smolpaws"): ParsedCommand[] {
  if (!markdown) return [];
  const text = normalizeNewlines(markdown);
  const { tokens, paragraphBreaks } = findTokens(text, agentLogin);
  const commands = tokens.filter((t) => t.provider !== null);
  if (!commands.length) return [];

  // Resolve texts back to front so "@smolpaws codex and @smolpaws claude: X" shares X.
  const texts: string[] = new Array(commands.length).fill("");
  for (let i = commands.length - 1; i >= 0; i -= 1) {
    const cmd = commands[i];
    const next = commands[i + 1];
    const paragraphEnd = paragraphBreaks.find((b) => b > cmd.commandEnd) ?? text.length;
    const stop = Math.min(paragraphEnd, next ? next.start : text.length);
    let body = text.slice(cmd.commandEnd, stop);
    if (!cleanCommandText(body)) {
      // Empty paragraph: use the rest of the comment, up to the next command.
      body = text.slice(cmd.commandEnd, next ? next.start : text.length);
    }
    const cleaned = cleanCommandText(body);
    if (next && CONNECTIVE_ONLY.test(cleaned)) {
      texts[i] = texts[i + 1];
    } else {
      texts[i] = cleaned;
    }
  }

  const seen = new Set<Provider>();
  const result: ParsedCommand[] = [];
  commands.forEach((cmd, i) => {
    const provider = cmd.provider as Provider;
    if (seen.has(provider)) return;
    seen.add(provider);
    result.push({ provider, text: texts[i] });
  });
  return result;
}

/** True if the body still contains a real router command for this provider. */
export function isRouterCommandPresent(
  markdown: string,
  provider: Provider,
  agentLogin = "smolpaws",
): boolean {
  return parseRouterCommands(markdown, agentLogin).some((c) => c.provider === provider);
}

/**
 * True if the body has a real `@smolpaws` mention and no router command.
 * A body with any router command is consumed entirely by the router so the
 * command never also reaches the local runner.
 */
export function isPlainSmolpawsMention(markdown: string, agentLogin = "smolpaws"): boolean {
  if (!markdown) return false;
  const { tokens } = findTokens(normalizeNewlines(markdown), agentLogin);
  return tokens.length > 0 && tokens.every((t) => t.provider === null);
}
