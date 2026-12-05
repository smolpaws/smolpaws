-- Durable intake and routing schema for the GitHub Worker.
-- One ledger for ordinary SmolPaws mentions (receipts) and for hosted
-- Codex/Claude requests (router_requests). Times are epoch milliseconds.

-- Replaces the Cache API dedupe (wasGithubMentionEnqueued / wasNotificationEnqueued).
CREATE TABLE IF NOT EXISTS mention_receipts (
  identity    TEXT PRIMARY KEY,           -- e.g. "comment:123", "notification:thr:updated_at"
  kind        TEXT NOT NULL,              -- 'mention' | 'notification' | 'baseline'
  created_at  INTEGER NOT NULL
);

-- Per-thread scan position for notification intake.
CREATE TABLE IF NOT EXISTS router_thread_scans (
  repo_id          INTEGER NOT NULL,
  thread_number    INTEGER NOT NULL,
  last_scanned_at  INTEGER NOT NULL,      -- items created/updated before (this - overlap) are skipped
  PRIMARY KEY (repo_id, thread_number)
);

CREATE TABLE IF NOT EXISTS router_requests (
  id                  TEXT PRIMARY KEY,   -- uuid, also used as provider metadata + hidden marker
  intake_kind         TEXT NOT NULL,      -- 'github' | 'direct'
  intake_key          TEXT NOT NULL UNIQUE,
  content_hash        TEXT NOT NULL,      -- sha256 of frozen_request; direct-intake conflict detection
  provider            TEXT NOT NULL,      -- 'claude' | 'codex'
  repo_id             INTEGER NOT NULL,
  repo_full_name      TEXT NOT NULL,
  thread_number       INTEGER NOT NULL,
  thread_kind         TEXT NOT NULL,      -- 'issue' | 'pull'
  surface             TEXT NOT NULL,      -- Surface
  source_id           INTEGER,            -- GitHub comment/review id, or issue/PR number for bodies
  source_url          TEXT,
  requester_kind      TEXT NOT NULL,      -- 'github_user' | 'service'
  requester_id        TEXT NOT NULL,      -- GitHub numeric id or service principal name
  requester_login     TEXT,
  frozen_request      TEXT NOT NULL,
  context_snapshot    TEXT,               -- labeled, capped thread snapshot
  context_truncated   INTEGER NOT NULL DEFAULT 0,
  policy_version      TEXT NOT NULL,
  target_sha          TEXT,               -- PR head assessed (pull threads)
  state               TEXT NOT NULL,      -- RequestState
  state_reason        TEXT,
  provider_session_id TEXT,
  provider_model      TEXT,
  log_key             TEXT,
  log_cursor          TEXT,
  log_bytes           INTEGER NOT NULL DEFAULT 0,
  result_kind         TEXT,               -- 'answer' | 'question'
  result_text         TEXT,
  usage_json          TEXT,
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_attempt_at     INTEGER NOT NULL,
  watchdog_at         INTEGER,
  lease_owner         TEXT,
  lease_expires_at    INTEGER,
  lease_version       INTEGER NOT NULL DEFAULT 0,
  budget_day          TEXT NOT NULL,      -- YYYY-MM-DD (UTC) the admission was charged to
  reply_marker        TEXT NOT NULL,      -- hidden marker for idempotent publication
  reply_body          TEXT,               -- prepared outbox body
  reply_comment_id    INTEGER,
  reply_url           TEXT,
  operator_notified   TEXT,               -- last state the operator was told about
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  dispatched_at       INTEGER,
  completed_at        INTEGER
);
CREATE INDEX IF NOT EXISTS router_requests_due ON router_requests (state, next_attempt_at);
CREATE INDEX IF NOT EXISTS router_requests_thread ON router_requests (repo_id, thread_number, provider, state);

-- Daily admission budget, reserved atomically at accept().
CREATE TABLE IF NOT EXISTS router_budget (
  day       TEXT PRIMARY KEY,
  admitted  INTEGER NOT NULL
);

-- Operator notices (dispatch/delivery unknown, budget pause, watchdog), outbox style.
CREATE TABLE IF NOT EXISTS router_operator_notices (
  id           TEXT PRIMARY KEY,          -- `${request_id}:${state}`
  request_id   TEXT NOT NULL,
  state        TEXT NOT NULL,
  body         TEXT NOT NULL,
  delivered_at INTEGER,
  attempts     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);

-- Small key/value for activation time and the per-surface migration baseline.
CREATE TABLE IF NOT EXISTS router_settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
