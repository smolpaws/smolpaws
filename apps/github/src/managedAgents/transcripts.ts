// Run logs in R2. Raw provider events/items are stored unchanged except for a
// secret-pattern scrub, as JSON Lines keyed by request id:
//
//   runs/{requestId}/chunks/{seq:000000}.jsonl   incremental pages (R2 has no append)
//   runs/{requestId}/events.jsonl                 full history written at the terminal read
//   runs/{requestId}/artifacts/{name}             patches and other output files
//
// read() returns events.jsonl (if any) followed by any chunks, in order. Every
// object carries customMetadata.expiresAt (epoch ms) so purgeExpiredRuns() can
// enforce the retention period.

import type { Clock, Provider, RunLogStore } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;

export function runPrefix(requestId: string): string {
  return `runs/${requestId}/`;
}
export function runLogKey(requestId: string): string {
  return `runs/${requestId}/events.jsonl`;
}
function chunkPrefix(requestId: string): string {
  return `runs/${requestId}/chunks/`;
}
function chunkKey(requestId: string, seq: number): string {
  return `${chunkPrefix(requestId)}${String(seq).padStart(6, "0")}.jsonl`;
}

function assertSafeId(requestId: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new Error(`invalid request id for run log: ${requestId}`);
}
function assertSafeName(name: string): void {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(name) || name.startsWith(".")) throw new Error(`invalid artifact name: ${name}`);
}

// ---------------------------------------------------------------- scrubbing

interface ScrubRule {
  kind: string;
  re: RegExp;
  /** Replacement; defaults to `[REDACTED:kind]` for the whole match. */
  replace?: (match: string, ...groups: string[]) => string;
}

const R = (kind: string) => `[REDACTED:${kind}]`;

// Order matters: specific shapes before the generic key=value rule.
const SCRUB_RULES: ScrubRule[] = [
  {
    kind: "private_key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  // Truncated PEM block without an END line: redact to the end of the string.
  { kind: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g },
  { kind: "github", re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { kind: "github", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: "anthropic", re: /\bsk-ant-[A-Za-z0-9_-]{10,}/g },
  { kind: "openai", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}/g },
  // Providers echo keys masked ("sk-proj-****…MV4A"); the visible tail still identifies the key.
  { kind: "masked_key", re: /\b(?:sk|ghp|gho|ghu|ghs|github_pat|xox[a-z])[-_][A-Za-z0-9_-]*\*{4,}[A-Za-z0-9]{0,8}/g },
  { kind: "aws", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    kind: "aws",
    re: /(aws_secret_access_key|aws_session_token)(\s*["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{16,})/gi,
    replace: (_m, key, sep) => `${key}${sep}${R("aws")}`,
  },
  { kind: "slack", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: "google", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g },
  {
    kind: "authorization",
    re: /(authorization\s*["']?\s*[:=]\s*["']?\s*(?:bearer|token|basic)\s+)([^\s"',;]+)/gi,
    replace: (_m, prefix) => `${prefix}${R("authorization")}`,
  },
  {
    kind: "bearer",
    re: /\b(bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi,
    replace: (m, prefix, value) => (value.startsWith("[REDACTED") ? m : `${prefix}${R("bearer")}`),
  },
  {
    // api_key=..., "client_secret": "...", PASSWORD: ..., github_token=...
    // The key must end in the word (so "max_tokens: 4096" or "tokenizer=x" are kept),
    // and the value must not be purely numeric or already redacted.
    kind: "secret",
    re: /([A-Za-z0-9_.-]*?(?:api[_-]?key|secret|token|password|passwd)(?![A-Za-z]))(\s*["']?\s*[:=]\s*["']?)((?!\[REDACTED)[^\s"',;}\]&]{4,})/gi,
    replace: (m, key, sep, value) => (/^\d+$/.test(value) || /^(true|false|null|none|undefined)$/i.test(value) ? m : `${key}${sep}${R("secret")}`),
  },
];

const SECRET_KEY_NAME = /(?:^|[_.-])(?:api[_-]?key|apikey|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|password|passwd|private[_-]?key|authorization)$/i;

export function scrubString(input: string): string {
  let out = input;
  for (const rule of SCRUB_RULES) {
    rule.re.lastIndex = 0;
    out = out.replace(rule.re, (match: string, ...rest: unknown[]) => {
      if (!rule.replace) return R(rule.kind);
      const groups = rest.filter((g): g is string => typeof g === "string");
      return rule.replace(match, ...groups);
    });
  }
  return out;
}

/**
 * Deep-walks a JSON-like value and redacts token-shaped strings. Object values
 * under secret-looking keys ("api_key", "token", "password", ...) are redacted
 * whole. Non-string leaves are kept as they are.
 */
export function scrubSecrets<T>(value: T): T {
  return walk(value, 0) as T;
}

function walk(value: unknown, depth: number): unknown {
  if (depth > 64) return "[REDACTED:depth]";
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0 && SECRET_KEY_NAME.test(k) && !/^\[REDACTED/.test(v)) {
        out[k] = R("secret");
      } else {
        out[k] = walk(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------- store

function toJsonl(events: unknown[]): string {
  return events.map((e) => JSON.stringify(scrubSecrets(e) ?? null)).join("\n") + (events.length ? "\n" : "");
}

function parseJsonl(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      out.push({ type: "smolpaws.unparseable_log_line", line });
    }
  }
  return out;
}

async function listAll(bucket: R2Bucket, prefix: string, includeMeta = false): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({
      prefix,
      cursor,
      limit: 1000,
      ...(includeMeta ? { include: ["customMetadata" as const] } : {}),
    });
    objects.push(...page.objects);
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  return objects;
}

export interface R2RunLogStoreOptions {
  retentionDays: number;
  clock: Clock;
}

export function createR2RunLogStore(bucket: R2Bucket, opts: R2RunLogStoreOptions): RunLogStore {
  const encoder = new TextEncoder();
  const meta = (provider?: Provider): Record<string, string> => {
    const m: Record<string, string> = {
      expiresAt: String(opts.clock.now() + opts.retentionDays * DAY_MS),
    };
    if (provider) m.provider = provider;
    return m;
  };

  async function nextSeq(requestId: string): Promise<number> {
    const chunks = await listAll(bucket, chunkPrefix(requestId));
    let max = -1;
    for (const o of chunks) {
      const m = /\/(\d+)\.jsonl$/.exec(o.key);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return max + 1;
  }

  return {
    async append(requestId, provider, events) {
      assertSafeId(requestId);
      const key = runLogKey(requestId);
      if (!events.length) return { key, bytes: 0 };
      const body = encoder.encode(toJsonl(events));
      const seq = await nextSeq(requestId);
      await bucket.put(chunkKey(requestId, seq), body, {
        httpMetadata: { contentType: "application/x-ndjson" },
        customMetadata: meta(provider),
      });
      return { key, bytes: body.byteLength };
    },

    async replaceWithFull(requestId, provider, pages) {
      assertSafeId(requestId);
      const key = runLogKey(requestId);
      // Buffer the pages: a partial full read must not destroy the incremental log.
      const parts: string[] = [];
      for await (const page of pages) {
        if (page.length) parts.push(toJsonl(page));
      }
      const body = encoder.encode(parts.join(""));
      await bucket.put(key, body, {
        httpMetadata: { contentType: "application/x-ndjson" },
        customMetadata: meta(provider),
      });
      const chunks = await listAll(bucket, chunkPrefix(requestId));
      for (let i = 0; i < chunks.length; i += 1000) {
        await bucket.delete(chunks.slice(i, i + 1000).map((o) => o.key));
      }
      return { key, bytes: body.byteLength };
    },

    async read(requestId) {
      assertSafeId(requestId);
      const events: unknown[] = [];
      let found = false;
      const full = await bucket.get(runLogKey(requestId));
      if (full) {
        found = true;
        events.push(...parseJsonl(await full.text()));
      }
      const chunks = (await listAll(bucket, chunkPrefix(requestId))).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      for (const c of chunks) {
        const obj = await bucket.get(c.key);
        if (!obj) continue;
        found = true;
        events.push(...parseJsonl(await obj.text()));
      }
      return found ? events : null;
    },

    async putArtifact(requestId, name, body) {
      assertSafeId(requestId);
      assertSafeName(name);
      const key = `${runPrefix(requestId)}artifacts/${name}`;
      const payload = typeof body === "string" ? scrubString(body) : body;
      await bucket.put(key, payload, { customMetadata: meta() });
      return key;
    },
  };
}

/** Deletes run-log objects whose customMetadata.expiresAt is at or before `now`. Returns the count deleted. */
export async function purgeExpiredRuns(bucket: R2Bucket, now: number): Promise<number> {
  const objects = await listAll(bucket, "runs/", true);
  const expired = objects
    .filter((o) => {
      const at = Number(o.customMetadata?.expiresAt);
      return Number.isFinite(at) && at <= now;
    })
    .map((o) => o.key);
  for (let i = 0; i < expired.length; i += 1000) {
    await bucket.delete(expired.slice(i, i + 1000));
  }
  return expired.length;
}
