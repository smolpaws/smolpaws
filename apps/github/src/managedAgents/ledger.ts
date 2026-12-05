// D1 ledger for the hosted mention router: admission + daily budget, leases,
// conditional progress, operator notices, receipts and per-thread scan marks.
//
// Concurrency model: every invariant is enforced inside a single SQL statement
// or a single D1 batch (which D1 runs as one transaction), never by a
// read-then-write across round trips.

import type {
  AcceptInput,
  AcceptResult,
  Lease,
  Ledger,
  Provider,
  ReceiptStore,
  RejectReason,
  RequestPatch,
  RequestState,
  RouterPolicy,
  RouterRequest,
  ThreadScanStore,
} from './types.js';
import { ACTIVE_STATES, OPERATOR_STATES } from './types.js';

/**
 * States that count against maxConcurrent: a provider session is (or may be about to be)
 * doing paid work. result_ready/publishing hold no session work, so a slow or switched-off
 * publisher (shadow mode) cannot starve dispatch.
 */
const IN_FLIGHT_STATES: readonly RequestState[] = ['dispatching', 'running'];
/**
 * States that block a newer accepted row on the same thread+provider, so answers land in
 * order. dispatch_unknown does not block: it waits for a human, and the thread must not.
 */
const THREAD_BLOCKING_STATES: readonly RequestState[] = ['dispatching', 'running', 'result_ready', 'publishing'];

const sqlList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');
const ACTIVE_SQL = sqlList(ACTIVE_STATES);
const IN_FLIGHT_SQL = sqlList(IN_FLIGHT_STATES);
const THREAD_BLOCKING_SQL = sqlList(THREAD_BLOCKING_STATES);
const OPERATOR_SQL = sqlList(OPERATOR_STATES);

// ---------------------------------------------------------------- helpers

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function intakeKeyFor(input: AcceptInput): string {
  if (input.intakeKind === 'github') {
    if (input.sourceId === undefined || input.sourceId === null) {
      throw new Error('github intake requires sourceId');
    }
    return `gh:${input.repoId}:${input.surface}:${input.sourceId}:${input.provider}`;
  }
  if (!input.clientRequestId) throw new Error('direct intake requires clientRequestId');
  return directKey(input.requesterId, input.clientRequestId, input.provider);
}

function directKey(principal: string, clientRequestId: string, provider: Provider): string {
  return `direct:${principal}:${clientRequestId}:${provider}`;
}

/** UTC calendar day (YYYY-MM-DD) the admission is charged to. */
export function budgetDayFor(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function validate(input: AcceptInput, policy: RouterPolicy): RejectReason | null {
  if (!policy.intakeEnabled) return 'intake_disabled';
  if (!policy.providerEnabled[input.provider]) return 'provider_disabled';
  if (!policy.allowedRepoIds.includes(input.repoId)) return 'repo_not_allowed';
  if (input.intakeKind === 'github') {
    if (input.requesterKind !== 'github_user') return 'requester_not_allowed';
    if (input.requesterId === policy.agentGithubId) return 'requester_not_allowed';
    if (!policy.requesterGithubIds.includes(input.requesterId)) return 'requester_not_allowed';
  } else {
    if (input.requesterKind !== 'service') return 'requester_not_allowed';
    if (!policy.servicePrincipals.includes(input.requesterId)) return 'requester_not_allowed';
  }
  if (input.request.trim() === '') return 'request_empty';
  if (new TextEncoder().encode(input.request).byteLength > policy.maxRequestBytes) return 'request_too_large';
  return null;
}

// ---------------------------------------------------------------- row mapping

type Row = Record<string, unknown>;

const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export function rowToRequest(r: Row): RouterRequest {
  return {
    id: String(r.id),
    intakeKind: r.intake_kind as RouterRequest['intakeKind'],
    intakeKey: String(r.intake_key),
    contentHash: String(r.content_hash),
    provider: r.provider as Provider,
    repoId: num(r.repo_id),
    repoFullName: String(r.repo_full_name),
    threadNumber: num(r.thread_number),
    threadKind: r.thread_kind as RouterRequest['threadKind'],
    surface: r.surface as RouterRequest['surface'],
    sourceId: numOrNull(r.source_id),
    sourceUrl: strOrNull(r.source_url),
    requesterKind: r.requester_kind as RouterRequest['requesterKind'],
    requesterId: String(r.requester_id),
    requesterLogin: strOrNull(r.requester_login),
    frozenRequest: String(r.frozen_request),
    contextSnapshot: strOrNull(r.context_snapshot),
    contextTruncated: Boolean(num(r.context_truncated)),
    policyVersion: String(r.policy_version),
    targetSha: strOrNull(r.target_sha),
    state: r.state as RequestState,
    stateReason: strOrNull(r.state_reason),
    providerSessionId: strOrNull(r.provider_session_id),
    providerModel: strOrNull(r.provider_model),
    logKey: strOrNull(r.log_key),
    logCursor: strOrNull(r.log_cursor),
    logBytes: num(r.log_bytes),
    resultKind: strOrNull(r.result_kind) as RouterRequest['resultKind'],
    resultText: strOrNull(r.result_text),
    usageJson: strOrNull(r.usage_json),
    attempts: num(r.attempts),
    nextAttemptAt: num(r.next_attempt_at),
    watchdogAt: numOrNull(r.watchdog_at),
    leaseOwner: strOrNull(r.lease_owner),
    leaseExpiresAt: numOrNull(r.lease_expires_at),
    leaseVersion: num(r.lease_version),
    budgetDay: String(r.budget_day),
    replyMarker: String(r.reply_marker),
    replyBody: strOrNull(r.reply_body),
    replyCommentId: numOrNull(r.reply_comment_id),
    replyUrl: strOrNull(r.reply_url),
    operatorNotified: strOrNull(r.operator_notified),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    dispatchedAt: numOrNull(r.dispatched_at),
    completedAt: numOrNull(r.completed_at),
  };
}

/** Explicit allow-list: patch key -> column. SQL is only ever built from these constants. */
const PATCH_COLUMNS: { readonly [K in keyof Required<RequestPatch>]: string } = {
  state: 'state',
  stateReason: 'state_reason',
  contextSnapshot: 'context_snapshot',
  contextTruncated: 'context_truncated',
  targetSha: 'target_sha',
  providerSessionId: 'provider_session_id',
  providerModel: 'provider_model',
  logKey: 'log_key',
  logCursor: 'log_cursor',
  logBytes: 'log_bytes',
  resultKind: 'result_kind',
  resultText: 'result_text',
  usageJson: 'usage_json',
  attempts: 'attempts',
  nextAttemptAt: 'next_attempt_at',
  watchdogAt: 'watchdog_at',
  replyBody: 'reply_body',
  replyCommentId: 'reply_comment_id',
  replyUrl: 'reply_url',
  operatorNotified: 'operator_notified',
  dispatchedAt: 'dispatched_at',
  completedAt: 'completed_at',
};

function patchValue(key: keyof RequestPatch, value: unknown): unknown {
  if (key === 'contextTruncated') return value ? 1 : 0;
  return value === undefined ? null : value;
}

// ---------------------------------------------------------------- ledger

export function createD1Ledger(db: D1Database): Ledger {
  async function get(requestId: string): Promise<RouterRequest | null> {
    const row = await db.prepare('SELECT * FROM router_requests WHERE id = ?').bind(requestId).first<Row>();
    return row ? rowToRequest(row) : null;
  }

  async function accept(input: AcceptInput, policy: RouterPolicy, now: number): Promise<AcceptResult> {
    const reason = validate(input, policy);
    if (reason) return { status: 'rejected', reason };

    const intakeKey = intakeKeyFor(input);
    // The hash covers the destination too: reusing a client request id for another
    // repository, thread or text is a conflict, not a silent "existing".
    const contentHash = await sha256Hex(`${input.repoId}\n${input.threadNumber}\n${input.request}`);
    const id = crypto.randomUUID();
    const day = budgetDayFor(now);

    // One transaction:
    //  1. ensure the budget row exists;
    //  2. insert the request only if the day still has budget (ON CONFLICT on
    //     intake_key makes duplicates a no-op);
    //  3. charge the budget only if *this* id was inserted (fresh uuid);
    //  4. read back whichever row owns the key.
    const results = await db.batch<Row>([
      db.prepare('INSERT INTO router_budget (day, admitted) VALUES (?, 0) ON CONFLICT(day) DO NOTHING').bind(day),
      db.prepare(
        `INSERT INTO router_requests (
           id, intake_kind, intake_key, content_hash, provider, repo_id, repo_full_name,
           thread_number, thread_kind, surface, source_id, source_url, requester_kind,
           requester_id, requester_login, frozen_request, policy_version, state,
           next_attempt_at, budget_day, reply_marker, created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?
         WHERE (SELECT admitted FROM router_budget WHERE day = ?) < ?
         ON CONFLICT(intake_key) DO NOTHING`,
      ).bind(
        id, input.intakeKind, intakeKey, contentHash, input.provider, input.repoId, input.repoFullName,
        input.threadNumber, input.threadKind, input.surface, input.sourceId ?? null, input.sourceUrl ?? null,
        input.requesterKind, input.requesterId, input.requesterLogin ?? null, input.request, policy.version,
        now, day, `<!-- smolpaws-router:run=${id} -->`, now, now,
        day, policy.dailyLimit,
      ),
      db.prepare(
        'UPDATE router_budget SET admitted = admitted + 1 WHERE day = ? AND EXISTS (SELECT 1 FROM router_requests WHERE id = ?)',
      ).bind(day, id),
      db.prepare('SELECT id, content_hash FROM router_requests WHERE intake_key = ?').bind(intakeKey),
    ]);

    const owner = results[3]?.results?.[0];
    if (!owner) return { status: 'rejected', reason: 'daily_budget_exhausted' };
    const ownerId = String(owner.id);
    if (ownerId === id) return { status: 'created', requestId: id };
    if (input.intakeKind === 'direct' && String(owner.content_hash) !== contentHash) {
      return { status: 'conflict', requestId: ownerId, reason: 'client_request_id reused with different content' };
    }
    // GitHub: an edited comment keeps its original frozen request.
    return { status: 'existing', requestId: ownerId };
  }

  async function claimDue(
    owner: string,
    now: number,
    leaseMs: number,
    limit: number,
    policy: RouterPolicy,
  ): Promise<Array<{ row: RouterRequest; lease: Lease }>> {
    if (limit <= 0) return [];
    const candidates = await db
      .prepare(
        `SELECT * FROM router_requests
         WHERE state IN (${ACTIVE_SQL})
           AND next_attempt_at <= ?
           AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(now, now, Math.max(limit * 4, 100))
      .all<Row>();

    const claimed: Array<{ row: RouterRequest; lease: Lease }> = [];
    const expires = now + leaseMs;
    for (const raw of candidates.results ?? []) {
      if (claimed.length >= limit) break;
      const row = rowToRequest(raw);
      let stmt: D1PreparedStatement;
      if (row.state === 'accepted') {
        // Admission into dispatch is decided inside the CAS itself, so two
        // concurrent ticks cannot both pass the concurrency / thread checks.
        // A claimed-but-not-yet-advanced accepted row (live lease) counts as
        // entering dispatch.
        stmt = db
          .prepare(
            `UPDATE router_requests
             SET lease_owner = ?, lease_expires_at = ?, lease_version = lease_version + 1
             WHERE id = ? AND lease_version = ? AND state = 'accepted'
               AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
               AND (SELECT COUNT(*) FROM router_requests
                    WHERE state IN (${IN_FLIGHT_SQL})
                       OR (state = 'accepted' AND lease_owner IS NOT NULL AND lease_expires_at > ?)) < ?
               AND NOT EXISTS (
                 SELECT 1 FROM router_requests o
                 WHERE o.repo_id = ? AND o.thread_number = ? AND o.provider = ? AND o.id <> ?
                   AND (o.state IN (${THREAD_BLOCKING_SQL})
                        OR (o.state = 'accepted' AND (o.created_at < ? OR (o.created_at = ? AND o.id < ?))))
               )`,
          )
          .bind(
            owner, expires, row.id, row.leaseVersion, now,
            now, policy.maxConcurrent,
            row.repoId, row.threadNumber, row.provider, row.id, row.createdAt, row.createdAt, row.id,
          );
      } else {
        stmt = db
          .prepare(
            `UPDATE router_requests
             SET lease_owner = ?, lease_expires_at = ?, lease_version = lease_version + 1
             WHERE id = ? AND lease_version = ?
               AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
          )
          .bind(owner, expires, row.id, row.leaseVersion, now);
      }
      const res = await stmt.run();
      if ((res.meta?.changes ?? 0) !== 1) continue;
      const version = row.leaseVersion + 1;
      claimed.push({
        row: { ...row, leaseOwner: owner, leaseExpiresAt: expires, leaseVersion: version },
        lease: { requestId: row.id, owner, version },
      });
    }
    return claimed;
  }

  async function advance(lease: Lease, patch: RequestPatch, now: number): Promise<{ ok: boolean; lease: Lease }> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const key of Object.keys(PATCH_COLUMNS) as Array<keyof RequestPatch>) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      sets.push(`${PATCH_COLUMNS[key]} = ?`);
      values.push(patchValue(key, patch[key]));
    }
    sets.push('updated_at = ?', 'lease_version = lease_version + 1');
    values.push(now);
    const res = await db
      .prepare(
        `UPDATE router_requests SET ${sets.join(', ')}
         WHERE id = ? AND lease_owner = ? AND lease_version = ?`,
      )
      .bind(...values, lease.requestId, lease.owner, lease.version)
      .run();
    if ((res.meta?.changes ?? 0) !== 1) return { ok: false, lease };
    return { ok: true, lease: { ...lease, version: lease.version + 1 } };
  }

  async function release(lease: Lease): Promise<boolean> {
    const res = await db
      .prepare(
        `UPDATE router_requests SET lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND lease_owner = ? AND lease_version = ?`,
      )
      .bind(lease.requestId, lease.owner, lease.version)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async function pendingOperatorNotices(limit: number): Promise<RouterRequest[]> {
    const res = await db
      .prepare(
        `SELECT * FROM router_requests
         WHERE (state IN (${OPERATOR_SQL}) AND (operator_notified IS NULL OR operator_notified <> state))
            OR operator_notified = 'pending:' || state
         ORDER BY updated_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(limit)
      .all<Row>();
    return (res.results ?? []).map(rowToRequest);
  }

  async function markOperatorNotified(
    requestId: string,
    state: string | null,
    expected: string | null,
  ): Promise<boolean> {
    const res = await db
      .prepare('UPDATE router_requests SET operator_notified = ? WHERE id = ? AND operator_notified IS ?')
      .bind(state, requestId, expected)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async function listForThread(repoId: number, threadNumber: number): Promise<RouterRequest[]> {
    const res = await db
      .prepare(
        `SELECT * FROM router_requests WHERE repo_id = ? AND thread_number = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .bind(repoId, threadNumber)
      .all<Row>();
    return (res.results ?? []).map(rowToRequest);
  }

  async function getByClientRequest(
    principal: string,
    clientRequestId: string,
    provider: Provider,
  ): Promise<RouterRequest | null> {
    const row = await db
      .prepare('SELECT * FROM router_requests WHERE intake_key = ?')
      .bind(directKey(principal, clientRequestId, provider))
      .first<Row>();
    return row ? rowToRequest(row) : null;
  }

  return {
    accept,
    get,
    claimDue,
    advance,
    release,
    pendingOperatorNotices,
    markOperatorNotified,
    listForThread,
    getByClientRequest,
  };
}

// ---------------------------------------------------------------- receipts / scans

export function createD1ReceiptStore(db: D1Database): ReceiptStore {
  return {
    async record(identity, kind, now) {
      const res = await db
        .prepare(
          'INSERT INTO mention_receipts (identity, kind, created_at) VALUES (?, ?, ?) ON CONFLICT(identity) DO NOTHING',
        )
        .bind(identity, kind, now)
        .run();
      return (res.meta?.changes ?? 0) === 1;
    },
    async has(identity) {
      const row = await db.prepare('SELECT 1 AS present FROM mention_receipts WHERE identity = ?').bind(identity).first();
      return row !== null;
    },
  };
}

export function createD1ThreadScanStore(db: D1Database): ThreadScanStore {
  return {
    async getLastScanned(repoId, threadNumber) {
      const row = await db
        .prepare('SELECT last_scanned_at FROM router_thread_scans WHERE repo_id = ? AND thread_number = ?')
        .bind(repoId, threadNumber)
        .first<{ last_scanned_at: number }>();
      return row ? Number(row.last_scanned_at) : null;
    },
    async setLastScanned(repoId, threadNumber, at) {
      await db
        .prepare(
          `INSERT INTO router_thread_scans (repo_id, thread_number, last_scanned_at) VALUES (?, ?, ?)
           ON CONFLICT(repo_id, thread_number) DO UPDATE SET last_scanned_at = excluded.last_scanned_at`,
        )
        .bind(repoId, threadNumber, at)
        .run();
    },
  };
}
