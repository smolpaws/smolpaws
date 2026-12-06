// Shared contracts for the hosted mention router (Codex via OpenAI Agents API,
// Claude via Claude Managed Agents). Every module in src/managedAgents codes
// against these types; nothing here imports the agent server, coordinator,
// personal memory or the local runner protocol.

export type Provider = "claude" | "codex";
export const PROVIDERS: readonly Provider[] = ["claude", "codex"] as const;

export type Surface =
  | "issue_comment"
  | "review_comment"
  | "review"
  | "issue_body"
  | "pr_body"
  | "direct";

export type ThreadKind = "issue" | "pull";

export type RequestState =
  | "accepted"
  | "dispatching"
  | "running"
  | "result_ready"
  | "publishing"
  | "delivered"
  | "awaiting_action"
  | "budget_paused"
  | "failed"
  | "canceled"
  | "dispatch_unknown"
  | "delivery_unknown";

/** States the cron tick still advances. */
export const ACTIVE_STATES: readonly RequestState[] = [
  "accepted",
  "dispatching",
  "running",
  "result_ready",
  "publishing",
] as const;

/** States that need a human (operator notice is sent once per state). */
export const OPERATOR_STATES: readonly RequestState[] = [
  "dispatch_unknown",
  "delivery_unknown",
  "budget_paused",
] as const;

// ---------------------------------------------------------------- intake

/** What intake (GitHub notification scan or the direct tool) hands to accept(). */
export interface AcceptInput {
  intakeKind: "github" | "direct";
  provider: Provider;
  repoId: number;
  repoFullName: string;
  threadNumber: number;
  threadKind: ThreadKind;
  surface: Surface;
  /** GitHub comment/review id; for issue_body/pr_body the issue/PR number. Absent for direct. */
  sourceId?: number;
  sourceUrl?: string;
  /** For github: the numeric author id as string. For direct: the authenticated service principal. */
  requesterKind: "github_user" | "service";
  requesterId: string;
  requesterLogin?: string;
  /** Direct intake only: caller-chosen stable id; retries with the same id return the same row. */
  clientRequestId?: string;
  /** The text of the request, already stripped to the command's argument. <= 16 KiB. */
  request: string;
}

export type AcceptResult =
  | { status: "created"; requestId: string }
  | { status: "existing"; requestId: string }
  | { status: "conflict"; requestId: string; reason: string } // same key, different content
  | { status: "rejected"; reason: RejectReason };

export type RejectReason =
  | "provider_disabled"
  | "intake_disabled"
  | "repo_not_allowed"
  | "requester_not_allowed"
  | "request_too_large"
  | "request_empty"
  | "daily_budget_exhausted";

/** One parsed command found in an authored Markdown body. */
export interface ParsedCommand {
  provider: Provider;
  /** The command argument: text after `@smolpaws <provider>` up to the end of the paragraph/block. */
  text: string;
}

// ---------------------------------------------------------------- ledger row

export interface RouterRequest {
  id: string;
  intakeKind: "github" | "direct";
  intakeKey: string;
  contentHash: string;
  provider: Provider;
  repoId: number;
  repoFullName: string;
  threadNumber: number;
  threadKind: ThreadKind;
  surface: Surface;
  sourceId: number | null;
  sourceUrl: string | null;
  requesterKind: "github_user" | "service";
  requesterId: string;
  requesterLogin: string | null;
  frozenRequest: string;
  contextSnapshot: string | null;
  contextTruncated: boolean;
  policyVersion: string;
  targetSha: string | null;
  state: RequestState;
  stateReason: string | null;
  providerSessionId: string | null;
  providerModel: string | null;
  logKey: string | null;
  logCursor: string | null;
  logBytes: number;
  resultKind: "answer" | "question" | null;
  resultText: string | null;
  usageJson: string | null;
  attempts: number;
  nextAttemptAt: number;
  watchdogAt: number | null;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  leaseVersion: number;
  budgetDay: string;
  replyMarker: string;
  replyBody: string | null;
  replyCommentId: number | null;
  replyUrl: string | null;
  operatorNotified: string | null;
  createdAt: number;
  updatedAt: number;
  dispatchedAt: number | null;
  completedAt: number | null;
}

/** A claimed row: every write must present the lease (owner + version). */
export interface Lease {
  requestId: string;
  owner: string;
  version: number;
}

/** Fields a lifecycle step may change when advancing a claimed row. */
export type RequestPatch = Partial<
  Pick<
    RouterRequest,
    | "state"
    | "stateReason"
    | "contextSnapshot"
    | "contextTruncated"
    | "targetSha"
    | "providerSessionId"
    | "providerModel"
    | "logKey"
    | "logCursor"
    | "logBytes"
    | "resultKind"
    | "resultText"
    | "usageJson"
    | "attempts"
    | "nextAttemptAt"
    | "watchdogAt"
    | "replyBody"
    | "replyCommentId"
    | "replyUrl"
    | "operatorNotified"
    | "dispatchedAt"
    | "completedAt"
  >
>;

export interface Ledger {
  /** Admit + reserve daily budget atomically. Idempotent on intake key. */
  accept(input: AcceptInput, policy: RouterPolicy, now: number): Promise<AcceptResult>;
  get(requestId: string): Promise<RouterRequest | null>;
  /**
   * Claim up to `limit` due rows (state in ACTIVE_STATES, next_attempt_at <= now,
   * lease free or expired), respecting one-active-per-(thread, provider) and the
   * global concurrency limit for rows entering dispatch. Returns leases.
   */
  claimDue(owner: string, now: number, leaseMs: number, limit: number, policy: RouterPolicy): Promise<Array<{ row: RouterRequest; lease: Lease }>>;
  /** Conditional update; returns false (and changes nothing) if the lease is stale. Bumps lease_version. */
  advance(lease: Lease, patch: RequestPatch, now: number): Promise<{ ok: boolean; lease: Lease }>;
  /** Clears lease owner/expiry (keeps version) so the next tick can claim. */
  release(lease: Lease): Promise<boolean>;
  /**
   * Operator-facing: rows in OPERATOR_STATES whose operator_notified != state, plus rows
   * whose operator_notified is `pending:<state>` (terminal states queued by the lifecycle).
   */
  pendingOperatorNotices(limit: number): Promise<RouterRequest[]>;
  /**
   * Compare-and-set on operator_notified: sets it to `state` only if it still equals
   * `expected`. Returns true if this caller won. Claim before sending, revert on failure,
   * so concurrent ticks never send the same notice twice.
   */
  markOperatorNotified(requestId: string, state: string | null, expected: string | null): Promise<boolean>;
  /** Active rows for the same thread+provider (serialization check / status). */
  listForThread(repoId: number, threadNumber: number): Promise<RouterRequest[]>;
  /** Direct-intake status lookup. */
  getByClientRequest(principal: string, clientRequestId: string, provider: Provider): Promise<RouterRequest | null>;
}

/** The router's own idempotency receipts in D1. Ordinary @smolpaws mentions keep their Cache API dedupe. */
export interface ReceiptStore {
  /** Returns true if this call inserted the receipt (first time), false if it existed. */
  record(identity: string, kind: "mention" | "notification" | "baseline", now: number): Promise<boolean>;
  has(identity: string): Promise<boolean>;
}

export interface ThreadScanStore {
  getLastScanned(repoId: number, threadNumber: number): Promise<number | null>;
  setLastScanned(repoId: number, threadNumber: number, at: number): Promise<void>;
}

// ---------------------------------------------------------------- policy/config

export interface RouterPolicy {
  version: string;               // e.g. "2026-12-05.1"
  allowedRepoIds: number[];      // e.g. [1043426082]
  requesterGithubIds: string[];  // enyst = "6080905"
  agentGithubId: string;         // smolpaws author id, ignored on intake
  agentLogin: string;            // "smolpaws"
  servicePrincipals: string[];   // allowed direct-intake principals, e.g. ["smolpaws-agent"]
  activationTime: number;        // items created before this are ignored
  intakeEnabled: boolean;
  publishEnabled: boolean;
  providerEnabled: Record<Provider, boolean>;
  maxConcurrent: number;         // 2
  dailyLimit: number;            // 20
  watchdogMs: number;            // 20 min
  maxRequestBytes: number;       // 16 KiB
  contextMaxComments: number;    // 20
  contextMaxBytes: number;       // 32 KiB
  contextPerCommentBytes: number;// e.g. 4 KiB
  scanOverlapMs: number;         // e.g. 2 min
  tickBudgetMs: number;          // e.g. 25 s
  leaseMs: number;               // e.g. 60 s
  logRetentionDays: number;      // 90
  runViewerBaseUrl: string;      // e.g. https://smolpaws.liberty-labs.org/runs/
}

// ---------------------------------------------------------------- providers

export type SessionStatus = "created" | "running" | "waiting" | "answered" | "failed";

export interface ProviderSessionInput {
  requestId: string;
  /** Fully assembled prompt: frozen request first, then labeled untrusted context. */
  prompt: string;
  repoFullName: string;
  /** Commit to check out / assess, when known. */
  targetSha: string | null;
  metadata: Record<string, string>;
}

export interface ProviderSessionHandle {
  sessionId: string;
  model: string;
}

export interface ProviderObservation {
  status: SessionStatus;
  /** Raw provider events/items since the cursor, unchanged, for the run log. */
  rawEvents: unknown[];
  nextCursor: string | null;
  /** True if more pages are immediately available after nextCursor. */
  hasMore: boolean;
  /** Final answer text for the current request when status === "answered". */
  answer?: string;
  /** When the agent stopped to ask a question instead of answering. */
  question?: string;
  failureReason?: string;
  usage?: Record<string, unknown>;
}

/** Thrown by adapters. ambiguous=true means the remote may have applied the mutation. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly ambiguous: boolean,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface ProviderAdapter {
  readonly provider: Provider;
  createSession(input: ProviderSessionInput): Promise<ProviderSessionHandle>;
  /**
   * Recovery after an ambiguous create: find a session tagged with this request id.
   * Returns null if none found; throws ProviderError if listing is unsupported/failed
   * (then the lifecycle parks the row as dispatch_unknown).
   */
  findSessionByRequestId(requestId: string, createdAfter: number): Promise<ProviderSessionHandle | null>;
  observe(sessionId: string, cursor: string | null): Promise<ProviderObservation>;
  /** Pages through the provider's full saved history (for the terminal full read). */
  fullHistory(sessionId: string): AsyncIterable<unknown[]>;
  cancel(sessionId: string): Promise<void>;
}

// ---------------------------------------------------------------- GitHub

export interface GithubThreadItem {
  surface: Surface;
  id: number;              // comment/review id, or issue/PR number for bodies
  authorId: string;
  authorLogin: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  url: string;
}

export interface GithubClient {
  listNotifications(sinceIso: string): Promise<unknown[]>;
  markThreadRead(threadId: string): Promise<void>;
  getRepository(fullName: string): Promise<{ id: number; fullName: string } | null>;
  /** GET /repositories/{id}; null if not found. */
  getRepositoryById(id: number): Promise<{ id: number; fullName: string } | null>;
  /** Thread kind and, for PRs, current head SHA. */
  getThread(repoFullName: string, number: number): Promise<{ kind: ThreadKind; headSha: string | null; body: GithubThreadItem; title: string } | null>;
  /** All comment-like items in a thread (issue comments, review comments, review summaries, body), fully paginated. */
  listThreadItems(repoFullName: string, number: number, sinceMs: number | null): Promise<GithubThreadItem[]>;
  /** Re-fetch a single source item; null if deleted. */
  getItem(repoFullName: string, threadNumber: number, surface: Surface, id: number): Promise<GithubThreadItem | null>;
  postIssueComment(repoFullName: string, number: number, body: string): Promise<{ id: number; url: string }>;
  /** SmolPaws-authored comments in the thread (fully paginated), for marker lookup after lost acks. */
  listAuthoredComments(repoFullName: string, number: number, authorId: string): Promise<Array<{ id: number; url: string; body: string }>>;
}

// ---------------------------------------------------------------- logs, operator, deps

export interface RunLogStore {
  /** Append raw provider events (scrubbed) as JSON Lines. Returns bytes written. */
  append(requestId: string, provider: Provider, events: unknown[]): Promise<{ key: string; bytes: number }>;
  /** Replace the log with the full history (terminal full read). */
  replaceWithFull(requestId: string, provider: Provider, pages: AsyncIterable<unknown[]>): Promise<{ key: string; bytes: number }>;
  read(requestId: string): Promise<unknown[] | null>;
  putArtifact(requestId: string, name: string, body: ArrayBuffer | string): Promise<string>;
}

export interface OperatorNotifier {
  notify(request: RouterRequest, state: RequestState, body: string): Promise<void>;
}

export interface Clock {
  now(): number;
}

export interface RouterDeps {
  ledger: Ledger;
  receipts: ReceiptStore;
  scans: ThreadScanStore;
  github: GithubClient;
  providers: Partial<Record<Provider, ProviderAdapter>>;
  logs: RunLogStore;
  operator: OperatorNotifier;
  clock: Clock;
  policy: RouterPolicy;
  /** Unique per tick, for lease ownership. */
  tickId: string;
  log?: (event: string, details: Record<string, unknown>) => void;
}
