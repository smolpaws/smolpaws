// GitHub REST client for the hosted router, acting as SmolPaws's user token.
// Only https://api.github.com is ever called. Lists are fully paginated with
// per_page/page until a short page (Link headers are not relied on).

import type { GithubClient, GithubThreadItem, Surface, ThreadKind } from "./types.js";

const API_BASE = "https://api.github.com";
const DEFAULT_USER_AGENT = "smolpaws-webhook";

export class GithubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
  ) {
    super(message);
    this.name = "GithubApiError";
  }
}

/** Primary or secondary rate limit; callers should back off until resetAt (ms epoch). */
export class GithubRateLimitError extends GithubApiError {
  constructor(
    message: string,
    status: number,
    url: string,
    readonly resetAt: number,
  ) {
    super(message, status, url);
    this.name = "GithubRateLimitError";
  }
}

export interface GithubClientOptions {
  userAgent?: string;
  /** Page size for comment/review lists (GitHub max 100). */
  perPage?: number;
  /** Notifications page size (GitHub max 50). */
  notificationsPerPage?: number;
  /** Safety cap; exceeding it throws instead of silently truncating. */
  maxPages?: number;
  /** Per-request timeout (default 15 s). */
  requestTimeoutMs?: number;
  now?: () => number;
}

export function isTrustedGithubApiUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "api.github.com" && !url.port && !url.username;
  } catch {
    return false;
  }
}

const REPO_FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function repoPath(fullName: string): string {
  if (!REPO_FULL_NAME.test(fullName) || fullName.split("/").some((part) => /^\.+$/.test(part))) {
    throw new Error(`Invalid repository full name: ${fullName}`);
  }
  return `/repos/${fullName}`;
}

function positiveInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return value;
}

/** GitHub timestamp → epoch ms; missing or malformed is 0 (before any activation time). */
export function parseTime(value: unknown): number {
  if (typeof value !== "string") return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

type ApiUser = { login?: string; id?: number } | null | undefined;

interface ApiComment {
  id: number;
  body?: string | null;
  user?: ApiUser;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
}

interface ApiReview {
  id: number;
  body?: string | null;
  user?: ApiUser;
  submitted_at?: string | null;
  html_url?: string;
  state?: string;
}

interface ApiIssue {
  number: number;
  title?: string;
  body?: string | null;
  user?: ApiUser;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
  pull_request?: unknown;
}

function commentItem(surface: Surface, c: ApiComment): GithubThreadItem {
  return {
    surface,
    id: c.id,
    authorId: c.user?.id != null ? String(c.user.id) : "",
    authorLogin: c.user?.login ?? "",
    body: c.body ?? "",
    createdAt: parseTime(c.created_at),
    updatedAt: parseTime(c.updated_at ?? c.created_at),
    url: c.html_url ?? "",
  };
}

function reviewItem(r: ApiReview): GithubThreadItem {
  const at = parseTime(r.submitted_at);
  return {
    surface: "review",
    id: r.id,
    authorId: r.user?.id != null ? String(r.user.id) : "",
    authorLogin: r.user?.login ?? "",
    body: r.body ?? "",
    createdAt: at,
    updatedAt: at,
    url: r.html_url ?? "",
  };
}

function bodyItem(issue: ApiIssue, kind: ThreadKind): GithubThreadItem {
  return {
    surface: kind === "pull" ? "pr_body" : "issue_body",
    id: issue.number,
    authorId: issue.user?.id != null ? String(issue.user.id) : "",
    authorLogin: issue.user?.login ?? "",
    body: issue.body ?? "",
    createdAt: parseTime(issue.created_at),
    updatedAt: parseTime(issue.updated_at ?? issue.created_at),
    url: issue.html_url ?? "",
  };
}

export function createGithubClient(
  token: string,
  fetcher: typeof fetch = fetch,
  opts: GithubClientOptions = {},
): GithubClient {
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  const perPage = opts.perPage ?? 100;
  const notificationsPerPage = opts.notificationsPerPage ?? 50;
  const maxPages = opts.maxPages ?? 30;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
  const now = opts.now ?? (() => Date.now());

  async function request(
    path: string,
    init: { method?: string; body?: unknown } = {},
    allowNotFound = false,
  ): Promise<Response | null> {
    const url = path.startsWith("https://") ? path : `${API_BASE}${path}`;
    if (!isTrustedGithubApiUrl(url)) {
      throw new Error(`Refusing to call untrusted GitHub API URL: ${url}`);
    }
    const headers = new Headers();
    headers.set("Accept", "application/vnd.github+json");
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("User-Agent", userAgent);
    headers.set("X-GitHub-Api-Version", "2022-11-28");
    let body: string | undefined;
    if (init.body !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(init.body);
    }
    // Bounded: a hung GitHub call must not hold the cron invocation (and ordinary mentions).
    const response = await fetcher(url, { method: init.method ?? "GET", headers, body, signal: AbortSignal.timeout(requestTimeoutMs) });
    if (response.ok) return response;

    if (allowNotFound && (response.status === 404 || response.status === 410)) {
      return null;
    }
    const text = await response.text().catch(() => "");
    if (response.status === 403 || response.status === 429) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      const retryAfter = response.headers.get("retry-after");
      // Secondary limits sometimes come with neither header; GitHub says so in the body.
      const secondary = /secondary rate limit|abuse detection/i.test(text);
      if (remaining === "0" || retryAfter !== null || secondary) {
        let resetAt = now() + 60_000;
        const retrySeconds = retryAfter !== null ? Number(retryAfter) : NaN;
        const resetEpoch = Number(response.headers.get("x-ratelimit-reset"));
        if (Number.isFinite(retrySeconds) && retrySeconds >= 0) {
          resetAt = now() + retrySeconds * 1000;
        } else if (Number.isFinite(resetEpoch) && resetEpoch > 0) {
          resetAt = resetEpoch * 1000;
        }
        throw new GithubRateLimitError(
          `GitHub rate limit (${response.status}) for ${url}`,
          response.status,
          url,
          resetAt,
        );
      }
    }
    throw new GithubApiError(
      `GitHub API ${response.status} for ${init.method ?? "GET"} ${url}: ${text.slice(0, 300)}`,
      response.status,
      url,
    );
  }

  async function getJson<T>(path: string, allowNotFound = false): Promise<T | null> {
    const response = await request(path, {}, allowNotFound);
    if (!response) return null;
    return (await response.json()) as T;
  }

  async function paginate<T>(path: string, params: Record<string, string>, size = perPage): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const qs = new URLSearchParams({ ...params, per_page: String(size), page: String(page) });
      const batch = await getJson<T[]>(`${path}?${qs.toString()}`);
      if (!Array.isArray(batch)) {
        throw new GithubApiError(`Expected a list from ${path}`, 200, `${API_BASE}${path}`);
      }
      all.push(...batch);
      if (batch.length < size) return all;
    }
    throw new GithubApiError(`Pagination limit (${maxPages} pages) exceeded for ${path}`, 200, `${API_BASE}${path}`);
  }

  async function fetchThread(repoFullName: string, number: number) {
    const base = repoPath(repoFullName);
    positiveInt(number, "thread number");
    const issue = await getJson<ApiIssue>(`${base}/issues/${number}`, true);
    if (!issue) return null;
    if (issue.pull_request) {
      const pull = await getJson<{ head?: { sha?: string }; body?: string | null; title?: string }>(
        `${base}/pulls/${number}`,
        true,
      );
      return {
        kind: "pull" as ThreadKind,
        headSha: pull?.head?.sha ?? null,
        body: bodyItem(issue, "pull"),
        title: issue.title ?? pull?.title ?? "",
      };
    }
    return { kind: "issue" as ThreadKind, headSha: null, body: bodyItem(issue, "issue"), title: issue.title ?? "" };
  }

  return {
    async listNotifications(sinceIso: string): Promise<unknown[]> {
      return paginate<unknown>("/notifications", { all: "true", since: sinceIso }, notificationsPerPage);
    },

    async markThreadRead(threadId: string): Promise<void> {
      if (!/^\d+$/.test(threadId)) throw new Error(`Invalid notification thread id: ${threadId}`);
      await request(`/notifications/threads/${threadId}`, { method: "PATCH" });
    },

    async getRepository(fullName: string) {
      const repo = await getJson<{ id: number; full_name: string }>(repoPath(fullName), true);
      return repo ? { id: repo.id, fullName: repo.full_name } : null;
    },

    async getRepositoryById(id: number) {
      positiveInt(id, "repository id");
      const repo = await getJson<{ id: number; full_name: string }>(`/repositories/${id}`, true);
      return repo ? { id: repo.id, fullName: repo.full_name } : null;
    },

    getThread: fetchThread,

    async listThreadItems(repoFullName: string, number: number, sinceMs: number | null) {
      const thread = await fetchThread(repoFullName, number);
      if (!thread) return [];
      const base = repoPath(repoFullName);
      const since: Record<string, string> = sinceMs != null ? { since: new Date(sinceMs).toISOString() } : {};
      const items: GithubThreadItem[] = [];
      if (sinceMs == null || thread.body.updatedAt >= sinceMs) items.push(thread.body);

      const comments = await paginate<ApiComment>(`${base}/issues/${number}/comments`, since);
      items.push(...comments.map((c) => commentItem("issue_comment", c)));

      if (thread.kind === "pull") {
        const reviewComments = await paginate<ApiComment>(`${base}/pulls/${number}/comments`, since);
        items.push(...reviewComments.map((c) => commentItem("review_comment", c)));
        const reviews = await paginate<ApiReview>(`${base}/pulls/${number}/reviews`, {});
        for (const r of reviews) {
          if (!r.submitted_at || !r.body) continue; // pending or body-less reviews
          const item = reviewItem(r);
          if (sinceMs != null && item.createdAt < sinceMs) continue;
          items.push(item);
        }
      }
      return items.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    },

    async getItem(repoFullName: string, threadNumber: number, surface: Surface, id: number) {
      const base = repoPath(repoFullName);
      positiveInt(id, "item id");
      switch (surface) {
        case "issue_comment": {
          const c = await getJson<ApiComment>(`${base}/issues/comments/${id}`, true);
          return c ? commentItem("issue_comment", c) : null;
        }
        case "review_comment": {
          const c = await getJson<ApiComment>(`${base}/pulls/comments/${id}`, true);
          return c ? commentItem("review_comment", c) : null;
        }
        case "review": {
          positiveInt(threadNumber, "thread number");
          const r = await getJson<ApiReview>(`${base}/pulls/${threadNumber}/reviews/${id}`, true);
          return r ? reviewItem(r) : null;
        }
        case "issue_body":
        case "pr_body": {
          const thread = await fetchThread(repoFullName, id);
          return thread ? thread.body : null;
        }
        default:
          throw new Error(`Surface ${surface} has no GitHub source`);
      }
    },

    async postIssueComment(repoFullName: string, number: number, body: string) {
      positiveInt(number, "thread number");
      const response = await request(`${repoPath(repoFullName)}/issues/${number}/comments`, {
        method: "POST",
        body: { body },
      });
      const created = (await response!.json()) as { id: number; html_url: string };
      return { id: created.id, url: created.html_url };
    },

    async listAuthoredComments(repoFullName: string, number: number, authorId: string) {
      positiveInt(number, "thread number");
      const comments = await paginate<ApiComment>(`${repoPath(repoFullName)}/issues/${number}/comments`, {});
      return comments
        .filter((c) => c.user?.id != null && String(c.user.id) === authorId)
        .map((c) => ({ id: c.id, url: c.html_url ?? "", body: c.body ?? "" }));
    },
  };
}
