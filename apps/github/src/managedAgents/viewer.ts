// Private run viewer: GET /runs/{requestId} renders one timeline across both
// providers; GET /runs/{requestId}.jsonl returns the raw (scrubbed) log.
// Both require a valid Cloudflare Access JWT (RS256, team JWKS, audience tag)
// for an allowlisted email. All rendered content is untrusted and escaped; the
// page carries no scripts and a strict CSP.

import type { Ledger, RouterRequest, RunLogStore } from "./types";

// ---------------------------------------------------------------- escaping

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpsUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function link(url: string | null | undefined, text: string): string {
  const safe = safeHttpsUrl(url);
  return safe ? `<a href="${escapeHtml(safe)}" rel="noreferrer noopener">${escapeHtml(text)}</a>` : escapeHtml(text);
}

const MAX_BLOCK_CHARS = 200_000;

function pre(text: string, cls = ""): string {
  const clipped = text.length > MAX_BLOCK_CHARS ? `${text.slice(0, MAX_BLOCK_CHARS)}\n… (${text.length - MAX_BLOCK_CHARS} more characters; see .jsonl)` : text;
  return `<pre${cls ? ` class="${cls}"` : ""}>${escapeHtml(clipped)}</pre>`;
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------- normalization

export type TimelineKind = "message" | "tool_call" | "tool_result" | "status" | "thinking" | "usage" | "other";

export interface TimelineEntry {
  kind: TimelineKind;
  label: string;
  role?: string;
  text?: string;
  data?: unknown;
  time?: string;
  callId?: string;
  isError?: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function blocksText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const b of content) {
    if (typeof b === "string") parts.push(b);
    else if (isObj(b)) {
      if (typeof b.text === "string") parts.push(b.text);
      else if (typeof b.thinking === "string") parts.push(b.thinking);
      else if (b.content !== undefined) parts.push(blocksText(b.content) ?? json(b.content));
      else parts.push(json(b));
    }
  }
  return parts.join("\n");
}

function timeOf(e: Obj): string | undefined {
  const t = e.processed_at ?? e.created_at ?? e.timestamp ?? e.time;
  if (typeof t === "string") return t;
  if (typeof t === "number" && Number.isFinite(t)) {
    const ms = t < 1e12 ? t * 1000 : t;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  return undefined;
}

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Maps one raw provider event/item (Claude Managed Agents or OpenAI Agents) to a timeline entry. */
export function normalizeEvent(raw: unknown): TimelineEntry {
  if (!isObj(raw)) return { kind: "other", label: "event", data: raw };
  // Some listings wrap the item: { item: {...} } / { event: {...} }.
  const e: Obj = isObj(raw.item) && !raw.type ? raw.item : isObj(raw.event) && !raw.type ? raw.event : raw;
  const type = str(e.type) ?? "event";
  const time = timeOf(e);
  const id = str(e.id);

  // ---- Claude Managed Agents
  if (type === "user.message" || type === "agent.message") {
    return { kind: "message", label: type, role: type.startsWith("user") ? "user" : "assistant", text: blocksText(e.content) ?? "", time };
  }
  if (type === "agent.thinking") {
    return { kind: "thinking", label: type, text: blocksText(e.content) ?? str(e.thinking) ?? "", time };
  }
  if (/^agent\.(mcp_|custom_)?tool_use$/.test(type)) {
    const name = str(e.name) ?? str(e.tool_name) ?? "tool";
    return { kind: "tool_call", label: `${type}: ${name}`, data: e.input ?? e.arguments ?? {}, time, callId: id };
  }
  if (/^(agent|user)\.(mcp_|custom_)?tool_result$/.test(type)) {
    const text = blocksText(e.content) ?? (e.output !== undefined ? (typeof e.output === "string" ? e.output : json(e.output)) : undefined);
    return {
      kind: "tool_result",
      label: type,
      text: text ?? json(e),
      time,
      callId: str(e.tool_use_id) ?? str(e.custom_tool_use_id) ?? str(e.mcp_tool_use_id),
      isError: e.is_error === true,
    };
  }
  if (type.startsWith("session.")) {
    const rest: Obj = { ...e };
    delete rest.type;
    delete rest.id;
    return { kind: "status", label: type, data: Object.keys(rest).length ? rest : undefined, time };
  }
  if (type.startsWith("span.")) {
    const usage = e.model_usage ?? e.usage;
    return { kind: usage ? "usage" : "other", label: type, data: usage ?? e, time };
  }

  // ---- OpenAI Agents session items
  if (type === "message") {
    const role = str(e.role) ?? "assistant";
    return { kind: "message", label: `message (${role})`, role, text: blocksText(e.content) ?? "", time };
  }
  if (type === "reasoning") {
    const summary = blocksText(e.summary) ?? blocksText(e.content) ?? "";
    return { kind: "thinking", label: type, text: summary, time };
  }
  if (type === "function_call" || type === "custom_tool_call" || type === "mcp_call") {
    const name = str(e.name) ?? "function";
    return {
      kind: "tool_call",
      label: `${type}: ${name}`,
      data: parseMaybeJson(e.arguments ?? e.input ?? {}),
      time,
      callId: str(e.call_id) ?? id,
    };
  }
  if (type.endsWith("_call_output") || type === "function_call_output") {
    const out = e.output;
    return {
      kind: "tool_result",
      label: type,
      text: typeof out === "string" ? out : blocksText(out) ?? json(out),
      time,
      callId: str(e.call_id) ?? id,
    };
  }
  if (type.endsWith("_call")) {
    const rest: Obj = { ...e };
    delete rest.type;
    return {
      kind: "tool_call",
      label: type + (str(e.name) ? `: ${e.name}` : ""),
      data: e.action ?? e.arguments ?? e.input ?? rest,
      time,
      callId: str(e.call_id) ?? id,
    };
  }
  return { kind: "other", label: type, data: e, time };
}

// ---------------------------------------------------------------- page

export const RUN_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const STYLE = `
body{font:14px/1.45 system-ui,sans-serif;margin:0 auto;max-width:1100px;padding:16px;color:#1b1b1f;background:#fafafa}
h1{font-size:20px}h2{font-size:16px;margin-top:28px;border-bottom:1px solid #ddd}
table.meta td{padding:2px 10px 2px 0;vertical-align:top}table.meta td:first-child{color:#666}
pre{white-space:pre-wrap;word-break:break-word;background:#fff;border:1px solid #e3e3e3;padding:8px;margin:4px 0;max-height:480px;overflow:auto}
.ev{border-left:4px solid #bbb;padding:4px 10px;margin:10px 0;background:#fff}
.ev .h{font-size:12px;color:#555}
.ev-message{border-color:#4a7}.ev-tool_call{border-color:#36c}.ev-tool_result{border-color:#79b}
.ev-status{border-color:#aaa}.ev-thinking{border-color:#c9a}.ev-usage{border-color:#da3}.ev-error{border-color:#c33}
.state{font-weight:600}
`;

function fmtTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return new Date(ms).toISOString();
}

function fmtDuration(a: number | null, b: number | null): string {
  if (a === null || b === null || b < a) return "—";
  const s = Math.round((b - a) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

function threadUrl(row: RouterRequest): string {
  return `https://github.com/${row.repoFullName}/${row.threadKind === "pull" ? "pull" : "issues"}/${row.threadNumber}`;
}

function renderEntry(entry: TimelineEntry, index: number): string {
  const cls = `ev ev-${entry.isError ? "error" : entry.kind}`;
  const bits = [`#${index + 1}`, escapeHtml(entry.label)];
  if (entry.role) bits.push(`role ${escapeHtml(entry.role)}`);
  if (entry.callId) bits.push(`call ${escapeHtml(entry.callId)}`);
  if (entry.time) bits.push(escapeHtml(entry.time));
  if (entry.isError) bits.push("error");
  let body = "";
  if (entry.text !== undefined) body += pre(entry.text);
  if (entry.data !== undefined) body += pre(typeof entry.data === "string" ? entry.data : json(entry.data));
  return `<div class="${cls}"><div class="h">${bits.join(" · ")}</div>${body}</div>`;
}

/** Self-contained HTML timeline for one request. All content is escaped. */
export function renderRunPage(row: RouterRequest, events: unknown[] | null): string {
  const entries = (events ?? []).map(normalizeEvent);
  const toolCalls = entries.filter((e) => e.kind === "tool_call").length;
  let usage: unknown = null;
  if (row.usageJson) usage = parseMaybeJson(row.usageJson);

  const meta: Array<[string, string]> = [
    ["Request", escapeHtml(row.id)],
    ["State", `<span class="state">${escapeHtml(row.state)}</span>${row.stateReason ? ` — ${escapeHtml(row.stateReason)}` : ""}`],
    ["Provider", escapeHtml(row.provider === "claude" ? "Claude (Claude Managed Agents)" : "Codex (OpenAI Agents API)")],
    ["Model", escapeHtml(row.providerModel ?? "—")],
    ["Session", escapeHtml(row.providerSessionId ?? "—")],
    ["Thread", link(threadUrl(row), `${row.repoFullName}#${row.threadNumber} (${row.threadKind})`)],
    ["Source", row.sourceUrl ? link(row.sourceUrl, `${row.surface} ${row.sourceId ?? ""}`) : escapeHtml(row.surface)],
    ["Requester", escapeHtml(`${row.requesterLogin ?? row.requesterId} (${row.requesterKind})`)],
    ["Assessed commit", escapeHtml(row.targetSha ?? "—")],
    ["Policy", escapeHtml(row.policyVersion)],
    ["Created", escapeHtml(fmtTime(row.createdAt))],
    ["Dispatched", escapeHtml(fmtTime(row.dispatchedAt))],
    ["Completed", escapeHtml(fmtTime(row.completedAt))],
    ["Run time", escapeHtml(fmtDuration(row.dispatchedAt, row.completedAt))],
    ["Log", escapeHtml(`${entries.length} events, ${toolCalls} tool calls, ${row.logBytes} bytes`)],
    ["Reply", row.replyUrl ? link(row.replyUrl, row.replyUrl) : "—"],
  ];

  const timeline = events === null ? "<p>No run log stored for this request.</p>" : entries.length ? entries.map(renderEntry).join("\n") : "<p>The run log is empty.</p>";

  const answerTitle = row.resultKind === "question" ? "Question from the agent" : "Final answer";
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(RUN_PAGE_CSP)}">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Run ${escapeHtml(row.id)} · ${escapeHtml(row.provider)} · ${escapeHtml(row.state)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>SmolPaws run ${escapeHtml(row.id)}</h1>
<table class="meta">${meta.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${v}</td></tr>`).join("")}</table>
<h2>Request</h2>
${pre(row.frozenRequest)}
<h2>Context${row.contextTruncated ? " (truncated)" : ""}</h2>
${row.contextSnapshot ? `<details><summary>Thread snapshot given to the agent (untrusted)</summary>${pre(row.contextSnapshot)}</details>` : "<p>No context snapshot.</p>"}
<h2>Timeline</h2>
${timeline}
<h2>${escapeHtml(answerTitle)}</h2>
${row.resultText ? pre(row.resultText) : "<p>No result recorded.</p>"}
<h2>Usage</h2>
${usage ? pre(json(usage)) : "<p>No usage recorded.</p>"}
</body>
</html>
`;
  return html;
}

// ---------------------------------------------------------------- Cloudflare Access

export interface AccessConfig {
  /** e.g. "smolpaws.cloudflareaccess.com" */
  teamDomain: string;
  /** Application audience (AUD) tag. */
  aud: string;
  /** Lower-cased comparison. */
  allowedEmails: string[];
  /** JWKS fetcher (defaults to global fetch); injected for tests. */
  fetchJwks?: (url: string) => Promise<Response>;
  /** Allowed clock skew in seconds (default 60). */
  clockSkewSec?: number;
}

export type AccessResult = { ok: true; email: string } | { ok: false; status: 401 | 403; reason: string };

interface Jwk {
  kid?: string;
  kty: string;
  n?: string;
  e?: string;
  alg?: string;
}

const jwksCache = new WeakMap<AccessConfig, { keys: Jwk[]; fetchedAt: number }>();
const JWKS_TTL_MS = 5 * 60_000;

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson(s: string): Obj {
  const v = JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
  if (!isObj(v)) throw new Error("not an object");
  return v;
}

async function loadJwks(config: AccessConfig, now: number, force: boolean): Promise<Jwk[]> {
  const cached = jwksCache.get(config);
  if (cached && !force && now - cached.fetchedAt < JWKS_TTL_MS) return cached.keys;
  const url = `https://${config.teamDomain}/cdn-cgi/access/certs`;
  const fetcher = config.fetchJwks ?? ((u: string) => fetch(u));
  const res = await fetcher(url);
  if (!res.ok) throw new Error(`jwks fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(config, { keys, fetchedAt: now });
  return keys;
}

/** Verifies a Cf-Access-Jwt-Assertion token: RS256 signature, iss, aud, exp/nbf, allowlisted email. */
export async function verifyAccessJwt(token: string | null, config: AccessConfig, now = Date.now()): Promise<AccessResult> {
  if (!config.teamDomain || !config.aud || !config.allowedEmails.length) {
    return { ok: false, status: 403, reason: "access not configured" };
  }
  if (!token) return { ok: false, status: 401, reason: "missing access token" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, status: 401, reason: "malformed token" };
  let header: Obj;
  let payload: Obj;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    header = b64urlJson(parts[0]);
    payload = b64urlJson(parts[1]);
    signature = b64urlToBytes(parts[2]);
  } catch {
    return { ok: false, status: 401, reason: "malformed token" };
  }
  if (header.alg !== "RS256") return { ok: false, status: 401, reason: "unsupported alg" };
  const kid = str(header.kid);

  let keys: Jwk[];
  try {
    keys = await loadJwks(config, now, false);
    if (kid && !keys.some((k) => k.kid === kid)) keys = await loadJwks(config, now, true);
  } catch {
    return { ok: false, status: 401, reason: "jwks unavailable" };
  }
  const candidates = keys.filter((k) => k.kty === "RSA" && k.n && k.e && (!kid || k.kid === kid));
  if (!candidates.length) return { ok: false, status: 401, reason: "unknown key" };

  const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  let valid = false;
  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      if (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, data)) {
        valid = true;
        break;
      }
    } catch {
      // try the next key
    }
  }
  if (!valid) return { ok: false, status: 401, reason: "bad signature" };

  const skew = config.clockSkewSec ?? 60;
  const nowSec = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || payload.exp + skew < nowSec) return { ok: false, status: 401, reason: "expired" };
  if (typeof payload.nbf === "number" && payload.nbf - skew > nowSec) return { ok: false, status: 401, reason: "not yet valid" };
  if (payload.iss !== `https://${config.teamDomain}`) return { ok: false, status: 401, reason: "wrong issuer" };
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(config.aud)) return { ok: false, status: 403, reason: "wrong audience" };
  const email = str(payload.email)?.toLowerCase();
  const allowed = config.allowedEmails.map((e) => e.trim().toLowerCase());
  if (!email || !allowed.includes(email)) return { ok: false, status: 403, reason: "email not allowed" };
  return { ok: true, email };
}

// ---------------------------------------------------------------- route

export interface RunsRouteDeps {
  ledger: Pick<Ledger, "get">;
  logs: Pick<RunLogStore, "read">;
  access: AccessConfig;
  now?: () => number;
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": RUN_PAGE_CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, no-store",
};

function respond(body: string | null, status: number, contentType = "text/plain; charset=utf-8"): Response {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, "Content-Type": contentType } });
}

/** GET /runs/{id} and /runs/{id}.jsonl behind Cloudflare Access. Returns null for other paths. */
export async function handleRunsRoute(request: Request, deps: RunsRouteDeps): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/runs" && !url.pathname.startsWith("/runs/")) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("method not allowed", { status: 405, headers: { ...SECURITY_HEADERS, Allow: "GET, HEAD" } });
  }
  // Only the signed Access assertion counts; a plain email header is never trusted.
  const auth = await verifyAccessJwt(request.headers.get("Cf-Access-Jwt-Assertion"), deps.access, deps.now?.() ?? Date.now());
  if (!auth.ok) return respond(auth.status === 401 ? "unauthorized" : "forbidden", auth.status);

  const m = /^\/runs\/([A-Za-z0-9_-]{1,128})(\.jsonl)?\/?$/.exec(url.pathname);
  if (!m) return respond("not found", 404);
  const row = await deps.ledger.get(m[1]);
  if (!row) return respond("not found", 404);
  const events = await deps.logs.read(row.id);
  const head = request.method === "HEAD";
  if (m[2]) {
    const body = (events ?? []).map((e) => JSON.stringify(e)).join("\n") + (events?.length ? "\n" : "");
    return respond(head ? null : body, 200, "application/x-ndjson; charset=utf-8");
  }
  return respond(head ? null : renderRunPage(row, events), 200, "text/html; charset=utf-8");
}
