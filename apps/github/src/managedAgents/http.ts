// Authenticated direct-intake interface for the SmolPaws agent's ask_codex /
// ask_claude / router_request_status tools.
//
//   POST /router/requests                  admit a direct request (idempotent on client_request_id)
//   GET  /router/requests/{id}             status of one of the caller's own requests
//   GET  /router/requests?client_request_id=&provider=
//
// The caller is identified ONLY by its bearer token (sha256-compared against the
// configured service token hashes). Nothing in the payload can choose or change
// the principal; identity-like payload fields are rejected outright.

import {
  PROVIDERS,
  type AcceptInput,
  type Clock,
  type Ledger,
  type Provider,
  type RejectReason,
  type RouterPolicy,
  type RouterRequest,
  type ThreadKind,
} from "./types.js";

export interface RouterApiDeps {
  ledger: Ledger;
  policy: RouterPolicy;
  clock: Clock;
  /** principal -> lowercase sha256 hex of that principal's bearer token. */
  serviceTokens: Record<string, string>;
  /**
   * Resolves the repository name and thread kind from GitHub by repository id. The caller's
   * name and kind are never trusted: everything downstream (sandbox mount, replies) uses these.
   */
  resolveTarget?: (repoId: number, threadNumber: number) => Promise<{ repoFullName: string; threadKind: ThreadKind } | null>;
}

const COLLECTION = "/router/requests";
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const MAX_BODY_BYTES = 64 * 1024;

const ALLOWED_FIELDS = new Set([
  "provider",
  "repository",
  "repository_id",
  "thread_number",
  "thread_kind",
  "client_request_id",
  "request",
]);

/** Fields that would let a caller pick an identity or intake path; always refused. */
const IDENTITY_FIELDS = new Set([
  "principal",
  "requester",
  "requester_id",
  "requesterid",
  "requester_kind",
  "requesterkind",
  "requester_login",
  "requesterlogin",
  "intake_kind",
  "intakekind",
  "surface",
  "source_id",
  "user",
  "actor",
  "author",
  "author_id",
  "on_behalf_of",
]);

const REJECT_STATUS: Record<RejectReason, number> = {
  requester_not_allowed: 403,
  repo_not_allowed: 403,
  provider_disabled: 403,
  intake_disabled: 403,
  request_too_large: 422,
  request_empty: 422,
  daily_budget_exhausted: 429,
};

/** Returns null when the path is not part of the router API. */
export async function handleRouterApi(request: Request, deps: RouterApiDeps): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== COLLECTION && !path.startsWith(`${COLLECTION}/`)) return null;

  const itemId = path === COLLECTION ? null : decodeSegment(path.slice(COLLECTION.length + 1));
  const allowed = itemId === null ? "GET, POST" : "GET";
  if (!allowed.split(", ").includes(request.method)) {
    return json(405, { error: "method_not_allowed" }, { allow: allowed });
  }

  const principal = await authenticate(request, deps.serviceTokens);
  if (!principal) {
    return json(401, { error: "unauthenticated" }, { "www-authenticate": 'Bearer realm="smolpaws-router"' });
  }

  if (request.method === "POST") return createRequest(request, principal, deps);
  if (itemId !== null) return statusById(itemId, principal, deps);
  return statusByClientRequest(url, principal, deps);
}

// ---------------------------------------------------------------- POST

async function createRequest(request: Request, principal: string, deps: RouterApiDeps): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(contentType)) {
    return json(415, { error: "unsupported_media_type" });
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    return json(413, { error: "payload_too_large" });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: "invalid_json" });
  }
  const parsed = validateCreate(body);
  if ("error" in parsed) return json(422, parsed);

  const { input } = parsed;
  if (deps.policy.allowedRepoIds.includes(input.repoId)) {
    if (!deps.resolveTarget) return json(503, { error: "unavailable", reason: "repository resolution is not configured" });
    const target = await deps.resolveTarget(input.repoId, input.threadNumber);
    if (!target) return json(422, invalid("thread_number", "no such issue or pull request in that repository"));
    if (target.repoFullName.toLowerCase() !== input.repoFullName.toLowerCase()) {
      return json(422, invalid("repository", "does not match repository_id"));
    }
    input.repoFullName = target.repoFullName;
    input.threadKind = target.threadKind;
  }
  // Policy (principal allowlist, repo, provider switches, size, budget) is the
  // ledger's single decision; its reject reason is surfaced as-is.
  const accept: AcceptInput = {
    intakeKind: "direct",
    surface: "direct",
    requesterKind: "service",
    requesterId: principal,
    clientRequestId: input.clientRequestId,
    provider: input.provider,
    repoId: input.repoId,
    repoFullName: input.repoFullName,
    threadNumber: input.threadNumber,
    threadKind: input.threadKind,
    request: input.request,
  };
  const result = await deps.ledger.accept(accept, deps.policy, deps.clock.now());

  switch (result.status) {
    case "rejected":
      return json(REJECT_STATUS[result.reason] ?? 422, { error: "rejected", reason: result.reason });
    case "conflict":
      return json(409, {
        error: "conflict",
        status: "conflict",
        request_id: result.requestId,
        reason: result.reason,
      });
    case "created":
    case "existing": {
      const row = await deps.ledger.get(result.requestId);
      return json(result.status === "created" ? 201 : 200, {
        request_id: result.requestId,
        status: result.status,
        state: row?.state ?? "accepted",
        run_url: runUrl(deps.policy, result.requestId),
      });
    }
  }
}

interface CreateFields {
  provider: Provider;
  repoFullName: string;
  repoId: number;
  threadNumber: number;
  threadKind: ThreadKind;
  clientRequestId: string;
  request: string;
}

type Invalid = { error: "invalid_request"; field: string; message: string };

function invalid(field: string, message: string): Invalid {
  return { error: "invalid_request", field, message };
}

function validateCreate(body: unknown): { input: CreateFields } | Invalid {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalid("body", "expected a JSON object");
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (IDENTITY_FIELDS.has(key.toLowerCase())) {
      return invalid(key, "the principal comes from the credential and cannot be set in the payload");
    }
    if (!ALLOWED_FIELDS.has(key)) return invalid(key, "unknown field");
  }
  const { provider, repository, repository_id, thread_number, thread_kind, client_request_id, request } = record;
  if (typeof provider !== "string" || !(PROVIDERS as readonly string[]).includes(provider)) {
    return invalid("provider", `expected one of ${PROVIDERS.join(", ")}`);
  }
  if (typeof repository !== "string" || !REPOSITORY.test(repository)) {
    return invalid("repository", "expected owner/name");
  }
  if (!isPositiveInt(repository_id)) return invalid("repository_id", "expected a positive integer");
  if (!isPositiveInt(thread_number)) return invalid("thread_number", "expected a positive integer");
  if (thread_kind !== "issue" && thread_kind !== "pull") return invalid("thread_kind", "expected issue or pull");
  if (typeof client_request_id !== "string" || !CLIENT_REQUEST_ID.test(client_request_id)) {
    return invalid("client_request_id", "expected 1-128 characters of [A-Za-z0-9._:-]");
  }
  if (typeof request !== "string") return invalid("request", "expected a string");
  return {
    input: {
      provider: provider as Provider,
      repoFullName: repository,
      repoId: repository_id,
      threadNumber: thread_number,
      threadKind: thread_kind,
      clientRequestId: client_request_id,
      request,
    },
  };
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// ---------------------------------------------------------------- GET

async function statusById(id: string | null, principal: string, deps: RouterApiDeps): Promise<Response> {
  if (id === null || !REQUEST_ID.test(id)) return notFound();
  const row = await deps.ledger.get(id);
  if (!ownedBy(row, principal)) return notFound();
  return json(200, statusBody(row, deps.policy));
}

async function statusByClientRequest(url: URL, principal: string, deps: RouterApiDeps): Promise<Response> {
  const clientRequestId = url.searchParams.get("client_request_id");
  const provider = url.searchParams.get("provider");
  if (clientRequestId === null || !CLIENT_REQUEST_ID.test(clientRequestId)) {
    return json(422, invalid("client_request_id", "expected 1-128 characters of [A-Za-z0-9._:-]"));
  }
  if (provider === null || !(PROVIDERS as readonly string[]).includes(provider)) {
    return json(422, invalid("provider", `expected one of ${PROVIDERS.join(", ")}`));
  }
  const row = await deps.ledger.getByClientRequest(principal, clientRequestId, provider as Provider);
  if (!ownedBy(row, principal)) return notFound();
  return json(200, statusBody(row, deps.policy));
}

function ownedBy(row: RouterRequest | null, principal: string): row is RouterRequest {
  return row !== null && row.intakeKind === "direct" && row.requesterKind === "service" && row.requesterId === principal;
}

function statusBody(row: RouterRequest, policy: RouterPolicy): Record<string, unknown> {
  return {
    request_id: row.id,
    state: row.state,
    state_reason: row.stateReason,
    provider: row.provider,
    repository: row.repoFullName,
    thread_number: row.threadNumber,
    result_kind: row.resultKind,
    reply_url: row.replyUrl,
    run_url: runUrl(policy, row.id),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
    dispatched_at: iso(row.dispatchedAt),
    completed_at: iso(row.completedAt),
  };
}

// ---------------------------------------------------------------- auth

async function authenticate(request: Request, serviceTokens: Record<string, string>): Promise<string | null> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer[ ]+([^\s]+)\s*$/i.exec(header);
  if (!match) return null;
  const presented = await sha256Hex(match[1]);
  // Compare against every configured hash without early exit.
  let found: string | null = null;
  for (const [principal, expected] of Object.entries(serviceTokens)) {
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/i.test(expected)) continue;
    if (constantTimeEqual(presented, expected.toLowerCase()) && found === null) found = principal;
  }
  return found;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------- helpers

function runUrl(policy: RouterPolicy, requestId: string): string {
  const base = policy.runViewerBaseUrl.endsWith("/") ? policy.runViewerBaseUrl : `${policy.runViewerBaseUrl}/`;
  return `${base}${encodeURIComponent(requestId)}`;
}

function iso(ms: number | null): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function decodeSegment(segment: string): string | null {
  if (segment.includes("/")) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function notFound(): Response {
  return json(404, { error: "not_found" });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}
