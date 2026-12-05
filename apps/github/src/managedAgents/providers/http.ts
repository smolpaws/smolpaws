// Shared HTTP plumbing for the two provider adapters: one fetch wrapper with a
// hard timeout, the error classification the lifecycle relies on, Retry-After
// parsing, and secret redaction. Keys are only ever placed in request headers.

import { ProviderError, type Provider } from "../types.js";

/** Kind of call, which decides how failures are classified. */
/** Page cap for a terminal full-history read in one Worker invocation. */
export const FULL_HISTORY_MAX_PAGES = 40;

export type CallKind =
  /** A remote mutation that starts paid work (session create). */
  | "create"
  /** A remote mutation that is safe to repeat (cancel / interrupt). */
  | "mutate"
  /** A read. */
  | "read";

/**
 * ProviderError with the extra facts a scheduler needs. Lifecycle code that only
 * knows ProviderError still works; code that knows this subclass can honour
 * `retryAfterMs`.
 */
export class ProviderHttpError extends ProviderError {
  constructor(
    message: string,
    ambiguous: boolean,
    retryable: boolean,
    status?: number,
    readonly retryAfterMs?: number,
    readonly errorType?: string,
    readonly requestId?: string,
  ) {
    super(message, ambiguous, retryable, status);
    this.name = "ProviderHttpError";
  }
}

export interface HttpClientOptions {
  provider: Provider;
  baseUrl: string;
  /** Headers added to every request (auth, version, beta). Never logged. */
  headers: Record<string, string>;
  /** Secrets that must never appear in an error message. */
  secrets: string[];
  fetcher: typeof fetch;
  timeoutMs: number;
}

export interface HttpResult<T> {
  status: number;
  body: T;
  headers: Headers;
}

const MAX_ERROR_DETAIL = 300;

/** Replace every secret (and anything shaped like an API key) with a marker. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  // Belt and braces: provider key shapes (sk-ant-..., sk-proj-..., sk-...).
  out = out.replace(/\bsk-[A-Za-z0-9_\-]{8,}/g, "[redacted]");
  return out;
}

/** Retry-After as milliseconds: delta-seconds, HTTP-date, or retry-after-ms. */
export function parseRetryAfter(headers: Headers, now = Date.now()): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.ceil(Number(ms));
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const value = raw.trim();
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

function classifyStatus(kind: CallKind, status: number): { ambiguous: boolean; retryable: boolean } {
  const serverSide = status >= 500;
  if (kind === "create") {
    // 5xx / 408: the server may have applied the create before failing.
    if (serverSide || status === 408) return { ambiguous: true, retryable: true };
    // 429 is rejected before processing; 409 is a state conflict. Retry later.
    if (status === 429 || status === 409) return { ambiguous: false, retryable: true };
    // Validation, auth, not found: the create definitely did not happen.
    return { ambiguous: false, retryable: false };
  }
  if (kind === "mutate") {
    if (serverSide || status === 408) return { ambiguous: true, retryable: true };
    if (status === 429 || status === 409) return { ambiguous: false, retryable: true };
    return { ambiguous: false, retryable: false };
  }
  if (serverSide || status === 408 || status === 409 || status === 429) {
    return { ambiguous: false, retryable: true };
  }
  return { ambiguous: false, retryable: false };
}

function describeErrorBody(body: unknown): { type?: string; message?: string } {
  if (!body || typeof body !== "object") return {};
  const err = (body as { error?: unknown }).error;
  if (err && typeof err === "object") {
    const e = err as { type?: unknown; message?: unknown; code?: unknown };
    return {
      type: typeof e.type === "string" ? e.type : typeof e.code === "string" ? e.code : undefined,
      message: typeof e.message === "string" ? e.message : undefined,
    };
  }
  return {};
}

export function createHttpClient(opts: HttpClientOptions) {
  const base = opts.baseUrl.replace(/\/+$/, "");

  function fail(
    op: string,
    kind: CallKind,
    detail: string,
    status?: number,
    extra: { retryAfterMs?: number; errorType?: string; requestId?: string } = {},
  ): never {
    const cls = status === undefined ? { ambiguous: kind !== "read", retryable: true } : classifyStatus(kind, status);
    const message = redact(`${opts.provider} ${op} failed: ${detail}`, opts.secrets).slice(0, MAX_ERROR_DETAIL + 80);
    throw new ProviderHttpError(message, cls.ambiguous, cls.retryable, status, extra.retryAfterMs, extra.errorType, extra.requestId);
  }

  async function request<T>(
    op: string,
    kind: CallKind,
    method: "GET" | "POST" | "DELETE",
    path: string,
    query?: URLSearchParams,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<HttpResult<T>> {
    const qs = query && [...query.keys()].length ? `?${query.toString()}` : "";
    const url = `${base}${path}${qs}`;
    const headers: Record<string, string> = { ...opts.headers, ...(extraHeaders ?? {}) };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await opts.fetcher(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      const reason = name === "TimeoutError" || name === "AbortError" ? `timed out after ${opts.timeoutMs} ms` : `network error (${name})`;
      fail(op, kind, reason);
    }
    const text = await response.text().catch(() => "");
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      const { type, message } = describeErrorBody(parsed);
      const detail = `HTTP ${response.status}${type ? ` ${type}` : ""}${message ? `: ${message.slice(0, MAX_ERROR_DETAIL)}` : ""}`;
      fail(op, kind, detail, response.status, {
        retryAfterMs: parseRetryAfter(response.headers),
        errorType: type,
        requestId: response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? undefined,
      });
    }
    if (text && parsed === undefined) {
      // 2xx with an unparseable body: for a create, the session may exist.
      fail(op, kind, `HTTP ${response.status} with a non-JSON body`, kind === "read" ? 502 : 500);
    }
    return { status: response.status, body: parsed as T, headers: response.headers };
  }

  return { request };
}

export type HttpClient = ReturnType<typeof createHttpClient>;

/** Base64url JSON cursor helpers (cursors are opaque to the lifecycle). */
export function encodeCursor(prefix: string, state: unknown): string {
  const json = JSON.stringify(state);
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  return `${prefix}${b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

export function decodeCursor<T>(prefix: string, cursor: string): T | null {
  if (!cursor.startsWith(prefix)) return null;
  try {
    const b64 = cursor.slice(prefix.length).replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function textOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((b) => {
      const r = asRecord(b);
      return (r.type === "text" || r.type === "output_text") && typeof r.text === "string" ? r.text : "";
    })
    .filter(Boolean)
    .join("\n\n");
}
