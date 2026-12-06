// Wiring for the hosted mention router: builds policy and dependencies from the
// Worker environment and exposes the three entry points the Worker calls:
// accept(request) (via intake and the direct API), tick() and the HTTP routes.

import { createGithubClient, parseTime } from "./githubClient.js";
import { handleRouterApi } from "./http.js";
import {
  assemblePrompt,
  buildContextSnapshot,
  freezeCheck,
  isAfterActivation,
  isRouterRepo,
  scanNotifications,
  type IntakeSummary,
} from "./intake.js";
import { parseRouterCommands } from "./mentions.js";
import { createD1Ledger, createD1ReceiptStore, createD1ThreadScanStore } from "./ledger.js";
import { tick, type LifecycleHooks, type TickSummary } from "./lifecycle.js";
import { createGithubIssueOperatorNotifier } from "./operator.js";
import { createProviders } from "./providers/index.js";
import { createR2RunLogStore, purgeExpiredRuns } from "./transcripts.js";
import type { AcceptInput, AcceptResult, Provider, RouterDeps, RouterPolicy } from "./types.js";
import { handleRunsRoute } from "./viewer.js";

export interface RouterEnv {
  DB?: D1Database;
  RUN_LOGS?: R2Bucket;
  GITHUB_USER_TOKEN?: string;
  ROUTER_POLICY_VERSION?: string;
  ROUTER_ALLOWED_REPO_IDS?: string;      // "1043426082"
  ROUTER_REQUESTER_GITHUB_IDS?: string;  // "6080905"
  ROUTER_AGENT_GITHUB_ID?: string;       // smolpaws numeric id
  ROUTER_AGENT_LOGIN?: string;
  ROUTER_ACTIVATION_TIME?: string;       // ISO time; unset = intake off
  ROUTER_INTAKE_ENABLED?: string;
  ROUTER_PUBLISH_ENABLED?: string;
  ROUTER_CLAUDE_ENABLED?: string;
  ROUTER_CODEX_ENABLED?: string;
  ROUTER_MAX_CONCURRENT?: string;
  ROUTER_DAILY_LIMIT?: string;
  ROUTER_WATCHDOG_MINUTES?: string;
  ROUTER_RUN_VIEWER_BASE_URL?: string;
  ROUTER_OBSERVE_INTERVAL_MS?: string;   // default 60000 (one cron tick)
  ROUTER_OPERATOR_ISSUE?: string;        // "owner/repo#123"
  ROUTER_SERVICE_TOKENS?: string;        // JSON {"smolpaws-agent":"<sha256 hex of token>"}
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ALLOWED_EMAILS?: string;
  [key: string]: unknown;
}

const flag = (v: string | undefined) => v === "1" || v?.toLowerCase() === "true";
/** Unset → default; set but not a positive whole number → NaN, which keeps intake off. */
const posInt = (v: string | undefined, d: number) => {
  if (v === undefined || v.trim() === "") return d;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : NaN;
};
const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Milliseconds between observations of a running session; 0 is allowed, malformed means 60 s. */
function observeInterval(v: string | undefined): number {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isSafeInteger(n) && n >= 0 ? n : 60_000;
}

export function routerConfigured(env: RouterEnv): env is RouterEnv & { DB: D1Database; RUN_LOGS: R2Bucket } {
  return Boolean(env.DB && env.RUN_LOGS);
}

/**
 * True only when notification intake will take this mention as a router command: the router
 * is bound and intake is on, the repository is on the allowlist, and the item was created at or
 * after activation. These are the gates scanNotifications applies. Intake also consumes commands
 * from authors it rejects, so the author is not part of the test. Everything else, including
 * provider-looking text such as "@smolpaws codex …", stays on the ordinary SmolPaws path.
 */
export function routerOwnsMention(
  env: RouterEnv,
  item: { body: string; repoId?: unknown; createdAt?: string | null },
): boolean {
  if (!routerConfigured(env) || !env.GITHUB_USER_TOKEN) return false;
  const policy = policyFromEnv(env);
  if (!policy.intakeEnabled) return false;
  if (parseRouterCommands(item.body, policy.agentLogin).length === 0) return false;
  return isRouterRepo(policy, item.repoId) && isAfterActivation(policy, parseTime(item.createdAt));
}

export function policyFromEnv(env: RouterEnv): RouterPolicy {
  const activation = env.ROUTER_ACTIVATION_TIME ? Date.parse(env.ROUTER_ACTIVATION_TIME) : NaN;
  const serviceTokens = parseServiceTokens(env.ROUTER_SERVICE_TOKENS);
  const maxConcurrent = posInt(env.ROUTER_MAX_CONCURRENT, 2);
  const dailyLimit = posInt(env.ROUTER_DAILY_LIMIT, 20);
  const watchdogMinutes = posInt(env.ROUTER_WATCHDOG_MINUTES, 20);
  const limitsValid = [maxConcurrent, dailyLimit, watchdogMinutes].every(Number.isFinite);
  return {
    version: env.ROUTER_POLICY_VERSION ?? "2026-12-05.1",
    allowedRepoIds: list(env.ROUTER_ALLOWED_REPO_IDS).map(Number).filter(Number.isInteger),
    requesterGithubIds: list(env.ROUTER_REQUESTER_GITHUB_IDS),
    agentGithubId: env.ROUTER_AGENT_GITHUB_ID ?? "",
    agentLogin: env.ROUTER_AGENT_LOGIN ?? "smolpaws",
    servicePrincipals: Object.keys(serviceTokens),
    // No activation time means intake stays off: nothing old can ever run.
    activationTime: Number.isFinite(activation) ? activation : Number.MAX_SAFE_INTEGER,
    // Intake also needs somewhere to send operator notices, or unknown states would go unseen.
    // A malformed limit keeps intake off rather than falling back to a default nobody chose.
    intakeEnabled:
      flag(env.ROUTER_INTAKE_ENABLED) && Number.isFinite(activation) && Boolean(parseIssueTarget(env.ROUTER_OPERATOR_ISSUE)) && limitsValid,
    publishEnabled: flag(env.ROUTER_PUBLISH_ENABLED),
    providerEnabled: { claude: flag(env.ROUTER_CLAUDE_ENABLED), codex: flag(env.ROUTER_CODEX_ENABLED) },
    // Invalid values fall to 0 so nothing is admitted even if a caller ignores intakeEnabled.
    maxConcurrent: Number.isFinite(maxConcurrent) ? maxConcurrent : 0,
    dailyLimit: Number.isFinite(dailyLimit) ? dailyLimit : 0,
    watchdogMs: (Number.isFinite(watchdogMinutes) ? watchdogMinutes : 20) * 60_000,
    maxRequestBytes: 16 * 1024,
    contextMaxComments: 20,
    contextMaxBytes: 32 * 1024,
    contextPerCommentBytes: 4 * 1024,
    scanOverlapMs: 2 * 60_000,
    tickBudgetMs: 25_000,
    leaseMs: 60_000,
    logRetentionDays: 90,
    runViewerBaseUrl: env.ROUTER_RUN_VIEWER_BASE_URL ?? "https://smolpaws.liberty-labs.org/runs/",
  };
}

function parseServiceTokens(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === "string" && /^[0-9a-f]{64}$/.test(e[1]),
      ),
    );
  } catch {
    return {};
  }
}

function parseIssueTarget(raw: string | undefined): { repoFullName: string; issueNumber: number } | null {
  const m = raw?.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  return m ? { repoFullName: m[1], issueNumber: Number(m[2]) } : null;
}

const REJECTION_TEXT: Record<string, string> = {
  daily_budget_exhausted: "today's request budget is used up; ask again tomorrow (UTC)",
  request_too_large: "the request is over 16 KiB; please shorten it and ask again in a new comment",
  request_empty: "the request has no text after the provider name",
  provider_disabled: "that provider is switched off right now",
  review_summary_unverifiable:
    "requests in a review summary can't be verified, because anyone with write access can edit one without a trace; please ask in a regular or inline comment",
};

export interface Router {
  policy: RouterPolicy;
  deps: RouterDeps;
  hooks: LifecycleHooks;
  accept(input: AcceptInput): Promise<AcceptResult>;
  intake(): Promise<IntakeSummary | null>;
  tick(): Promise<TickSummary>;
  fetch(request: Request): Promise<Response | null>;
  purge(): Promise<number>;
}

export function createRouter(
  env: RouterEnv & { DB: D1Database; RUN_LOGS: R2Bucket },
  fetcher: typeof fetch = fetch,
  clock = { now: () => Date.now() },
): Router {
  const policy = policyFromEnv(env);
  const ledger = createD1Ledger(env.DB);
  const github = createGithubClient(env.GITHUB_USER_TOKEN ?? "", fetcher, { now: clock.now });
  const operatorTarget = parseIssueTarget(env.ROUTER_OPERATOR_ISSUE);
  const operator = operatorTarget
    ? createGithubIssueOperatorNotifier(github, operatorTarget)
    : {
        async notify(row: { id: string }, state: string) {
          // Without a configured channel the notice still reaches the Worker log; the row keeps its state.
          console.error("router.operator_notice_unrouted", { requestId: row.id, state });
          throw new Error("ROUTER_OPERATOR_ISSUE is not configured");
        },
      };
  const providers = createProviders(env as Record<string, string | undefined>, fetcher);
  const deps: RouterDeps = {
    ledger,
    receipts: createD1ReceiptStore(env.DB),
    scans: createD1ThreadScanStore(env.DB),
    github,
    providers,
    logs: createR2RunLogStore(env.RUN_LOGS, { retentionDays: policy.logRetentionDays, clock }),
    operator,
    clock,
    policy,
    tickId: crypto.randomUUID(),
    log: (event, details) => console.log(event, details),
  };
  const hooks: LifecycleHooks = {
    observeIntervalMs: observeInterval(env.ROUTER_OBSERVE_INTERVAL_MS),
    freezeCheck: (row) => freezeCheck(github, row, policy.agentLogin),
    async buildContext(row) {
      if (row.intakeKind === "direct") {
        const thread = await github.getThread(row.repoFullName, row.threadNumber);
        const targetSha = thread?.headSha ?? null;
        const prompt = assemblePrompt({ ...row, targetSha }, null, { title: thread?.title, headSha: targetSha });
        return { snapshot: null, truncated: false, targetSha, prompt };
      }
      const thread = await github.getThread(row.repoFullName, row.threadNumber);
      const items = await github.listThreadItems(row.repoFullName, row.threadNumber, null);
      const snap = buildContextSnapshot(items, row.sourceId ?? -1, policy);
      const targetSha = thread?.headSha ?? null;
      const prompt = assemblePrompt({ ...row, targetSha }, snap, { title: thread?.title, headSha: targetSha });
      return { snapshot: snap.text, truncated: snap.truncated, targetSha, prompt };
    },
  };
  const accept = (input: AcceptInput) => ledger.accept(input, policy, clock.now());
  const serviceTokens = parseServiceTokens(env.ROUTER_SERVICE_TOKENS);

  return {
    policy,
    deps,
    hooks,
    accept,
    async intake() {
      if (!env.GITHUB_USER_TOKEN || !policy.intakeEnabled) return null;
      return scanNotifications({
        github, scans: deps.scans, policy, clock, log: deps.log, accept,
        async onRejected(input, reason) {
          if (!policy.publishEnabled) {
            deps.log?.("router.intake.rejection_not_posted", { repoId: input.repoId, thread: input.threadNumber, reason });
            return;
          }
          // Claim first (D1 receipt) so rescans of the thread never post twice.
          const key = `rejected:${input.repoId}:${input.surface}:${input.sourceId}:${input.provider}`;
          if (!(await deps.receipts.record(key, "mention", clock.now()))) return;
          const body = [
            `<!-- smolpaws-router:rejected=${key} -->`,
            `🐾 I did not start ${input.provider === "claude" ? "Claude" : "Codex"} for [this request](${input.sourceUrl ?? ""}): ${REJECTION_TEXT[reason] ?? reason}.`,
          ].join("\n");
          await github.postIssueComment(input.repoFullName, input.threadNumber, body);
        },
      });
    },
    tick: () => tick({ ...deps, tickId: crypto.randomUUID() }, hooks),
    async fetch(request) {
      const api = await handleRouterApi(request, {
        ledger, policy, clock, serviceTokens,
        async resolveTarget(repoId, threadNumber) {
          const repo = await github.getRepositoryById(repoId);
          if (!repo) return null;
          const thread = await github.getThread(repo.fullName, threadNumber);
          return thread ? { repoFullName: repo.fullName, threadKind: thread.kind } : null;
        },
      });
      if (api) return api;
      return handleRunsRoute(request, {
        ledger,
        logs: deps.logs,
        access: {
          teamDomain: env.ACCESS_TEAM_DOMAIN ?? "",
          aud: env.ACCESS_AUD ?? "",
          allowedEmails: list(env.ACCESS_ALLOWED_EMAILS),
          fetchJwks: (url) => fetcher(url),
        },
        now: clock.now,
      });
    },
    purge: () => purgeExpiredRuns(env.RUN_LOGS, clock.now()),
  };
}

export { parseRouterCommands } from "./mentions.js";
export type { Provider };
