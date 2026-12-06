import assert from "node:assert/strict";
import test from "node:test";
import {
  GithubApiError,
  GithubRateLimitError,
  createGithubClient,
} from "../../managedAgents/githubClient.js";

type Call = { url: string; method: string; headers: Headers; body?: string };
type Route = (call: Call) => Response | undefined;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function fakeFetch(routes: Record<string, Response | (() => Response)> | Route) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    if (typeof routes === "function") {
      const r = routes(call);
      if (r) return r;
    } else {
      const r = routes[call.url];
      if (r) return typeof r === "function" ? r() : r.clone();
    }
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  return { fetcher, calls };
}

const API = "https://api.github.com/repos/OpenHands/software-agent-sdk";
const user = (id: number, login = `u${id}`) => ({ id, login });
const comment = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  body: `c${id}`,
  user: user(6080905, "enyst"),
  created_at: "2026-12-05T10:00:00Z",
  updated_at: "2026-12-05T10:00:00Z",
  html_url: `https://github.com/x/y/issues/1#issuecomment-${id}`,
  ...extra,
});

test("sends GitHub headers and only calls api.github.com", async () => {
  const { fetcher, calls } = fakeFetch({
    [`${API}`]: json({ id: 1043426082, full_name: "OpenHands/software-agent-sdk" }),
  });
  const client = createGithubClient("tok", fetcher);
  assert.deepEqual(await client.getRepository("OpenHands/software-agent-sdk"), {
    id: 1043426082,
    fullName: "OpenHands/software-agent-sdk",
  });
  assert.equal(calls.length, 1);
  const h = calls[0].headers;
  assert.equal(h.get("Accept"), "application/vnd.github+json");
  assert.equal(h.get("Authorization"), "Bearer tok");
  assert.equal(h.get("User-Agent"), "smolpaws-webhook");
  assert.equal(h.get("X-GitHub-Api-Version"), "2022-11-28");
  await assert.rejects(client.getRepository("../evil"), /Invalid repository/);
});

test("getRepository 404 -> null", async () => {
  const { fetcher } = fakeFetch({});
  const client = createGithubClient("tok", fetcher);
  assert.equal(await client.getRepository("a/b"), null);
});

test("listNotifications paginates with all=true and since", async () => {
  const since = "2026-12-05T10:00:00.000Z";
  const page = (p: number) =>
    `https://api.github.com/notifications?all=true&since=2026-12-05T10%3A00%3A00.000Z&per_page=50&page=${p}`;
  const full = Array.from({ length: 50 }, (_, i) => ({ id: String(i) }));
  const { fetcher, calls } = fakeFetch({ [page(1)]: json(full), [page(2)]: json([{ id: "x" }]) });
  const client = createGithubClient("tok", fetcher);
  const list = await client.listNotifications(since);
  assert.equal(list.length, 51);
  assert.deepEqual(calls.map((c) => c.url), [page(1), page(2)]);
});

test("markThreadRead PATCHes the thread", async () => {
  const { fetcher, calls } = fakeFetch({
    "https://api.github.com/notifications/threads/123": new Response(null, { status: 205 }),
  });
  await createGithubClient("tok", fetcher).markThreadRead("123");
  assert.equal(calls[0].method, "PATCH");
  await assert.rejects(createGithubClient("tok", fetcher).markThreadRead("1/../x"), /Invalid/);
});

test("getThread for issue and pull", async () => {
  const issue = { number: 7, title: "T", body: "b", user: user(1), created_at: "2026-12-05T10:00:00Z", updated_at: "2026-12-05T11:00:00Z", html_url: "https://github.com/x/y/issues/7" };
  const { fetcher, calls } = fakeFetch({
    [`${API}/issues/7`]: json(issue),
    [`${API}/issues/8`]: json({ ...issue, number: 8, pull_request: {} }),
    [`${API}/pulls/8`]: json({ head: { sha: "abc123" } }),
  });
  const client = createGithubClient("tok", fetcher);
  const t7 = await client.getThread("OpenHands/software-agent-sdk", 7);
  assert.equal(t7?.kind, "issue");
  assert.equal(t7?.headSha, null);
  assert.equal(t7?.body.surface, "issue_body");
  assert.equal(t7?.body.authorId, "1");
  const t8 = await client.getThread("OpenHands/software-agent-sdk", 8);
  assert.equal(t8?.kind, "pull");
  assert.equal(t8?.headSha, "abc123");
  assert.equal(t8?.body.surface, "pr_body");
  assert.equal(t8?.body.id, 8);
  assert.ok(calls.some((c) => c.url === `${API}/pulls/8`));
  assert.equal(await client.getThread("OpenHands/software-agent-sdk", 9), null);
});

test("listThreadItems paginates 3 pages and merges PR surfaces", async () => {
  const sinceMs = Date.parse("2026-12-05T09:00:00Z");
  const since = "since=2026-12-05T09%3A00%3A00.000Z";
  const pr = { number: 5, title: "PR", body: "@smolpaws codex x", user: user(6080905, "enyst"), created_at: "2026-12-05T09:30:00Z", updated_at: "2026-12-05T09:30:00Z", html_url: "https://github.com/x/y/pull/5", pull_request: {} };
  const page = (n: number, start: number) => Array.from({ length: n }, (_, i) => comment(start + i));
  const { fetcher, calls } = fakeFetch({
    [`${API}/issues/5`]: json(pr),
    [`${API}/pulls/5`]: json({ head: { sha: "s" } }),
    [`${API}/issues/5/comments?${since}&per_page=2&page=1`]: json(page(2, 100)),
    [`${API}/issues/5/comments?${since}&per_page=2&page=2`]: json(page(2, 102)),
    [`${API}/issues/5/comments?${since}&per_page=2&page=3`]: json(page(1, 104)),
    [`${API}/pulls/5/comments?${since}&per_page=2&page=1`]: json([comment(200)]),
    [`${API}/pulls/5/reviews?per_page=2&page=1`]: json([
      { id: 300, body: "old", user: user(1), submitted_at: "2026-12-05T08:00:00Z", html_url: "h" },
      { id: 301, body: "@smolpaws claude y", user: user(6080905), submitted_at: "2026-12-05T10:00:00Z", html_url: "h2" },
    ]),
    [`${API}/pulls/5/reviews?per_page=2&page=2`]: json([
      { id: 302, body: "", user: user(1), submitted_at: "2026-12-05T10:00:00Z" },
      { id: 303, body: "pending", user: user(1), submitted_at: null },
    ]),
    [`${API}/pulls/5/reviews?per_page=2&page=3`]: json([]),
  });
  const client = createGithubClient("tok", fetcher, { perPage: 2 });
  const items = await client.listThreadItems("OpenHands/software-agent-sdk", 5, sinceMs);
  const ids = items.map((i) => `${i.surface}:${i.id}`).sort();
  assert.deepEqual(ids, [
    "issue_comment:100", "issue_comment:101", "issue_comment:102", "issue_comment:103", "issue_comment:104",
    "pr_body:5", "review:301", "review_comment:200",
  ]);
  const commentCalls = calls.filter((c) => c.url.includes("/issues/5/comments")).map((c) => c.url);
  assert.equal(commentCalls.length, 3, "three pages, stop at short page");
  const review = items.find((i) => i.surface === "review")!;
  assert.equal(review.authorId, "6080905");
  assert.equal(typeof review.authorId, "string");
  assert.equal(review.createdAt, Date.parse("2026-12-05T10:00:00Z"));
});

test("listThreadItems omits an unchanged body when since is later", async () => {
  const issue = { number: 3, body: "x", user: user(1), created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" };
  const { fetcher } = fakeFetch({
    [`${API}/issues/3`]: json(issue),
    [`${API}/issues/3/comments?since=2026-12-05T00%3A00%3A00.000Z&per_page=100&page=1`]: json([]),
  });
  const items = await createGithubClient("tok", fetcher).listThreadItems(
    "OpenHands/software-agent-sdk", 3, Date.parse("2026-12-05T00:00:00Z"));
  assert.deepEqual(items, []);
});

test("getItem per surface; 404 -> null", async () => {
  const { fetcher } = fakeFetch({
    [`${API}/issues/comments/11`]: json(comment(11)),
    [`${API}/pulls/comments/12`]: json(comment(12)),
    [`${API}/pulls/5/reviews/13`]: json({ id: 13, body: "r", user: user(2), submitted_at: "2026-12-05T10:00:00Z" }),
    [`${API}/issues/5`]: json({ number: 5, body: "pb", user: user(3), pull_request: {} }),
    [`${API}/pulls/5`]: json({ head: { sha: "h" } }),
  });
  const c = createGithubClient("tok", fetcher);
  const repo = "OpenHands/software-agent-sdk";
  assert.equal((await c.getItem(repo, 5, "issue_comment", 11))?.surface, "issue_comment");
  assert.equal((await c.getItem(repo, 5, "review_comment", 12))?.surface, "review_comment");
  assert.equal((await c.getItem(repo, 5, "review", 13))?.authorId, "2");
  assert.equal((await c.getItem(repo, 5, "pr_body", 5))?.body, "pb");
  assert.equal(await c.getItem(repo, 5, "issue_comment", 99), null);
  await assert.rejects(c.getItem(repo, 5, "direct", 1));
});

test("postIssueComment posts JSON and returns id/url", async () => {
  const { fetcher, calls } = fakeFetch({
    [`${API}/issues/5/comments`]: json({ id: 77, html_url: "https://github.com/c/77" }, 201),
  });
  const out = await createGithubClient("tok", fetcher).postIssueComment("OpenHands/software-agent-sdk", 5, "hello");
  assert.deepEqual(out, { id: 77, url: "https://github.com/c/77" });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(calls[0].body!), { body: "hello" });
});

test("listAuthoredComments paginates every page and filters by author id", async () => {
  const mk = (id: number, uid: number) => comment(id, { user: user(uid, "smolpaws") });
  const { fetcher, calls } = fakeFetch({
    [`${API}/issues/5/comments?per_page=2&page=1`]: json([mk(1, 42), mk(2, 1)]),
    [`${API}/issues/5/comments?per_page=2&page=2`]: json([mk(3, 1), mk(4, 42)]),
    [`${API}/issues/5/comments?per_page=2&page=3`]: json([mk(5, 42)]),
  });
  const out = await createGithubClient("tok", fetcher, { perPage: 2 }).listAuthoredComments(
    "OpenHands/software-agent-sdk", 5, "42");
  assert.deepEqual(out.map((c) => c.id), [1, 4, 5]);
  assert.equal(calls.length, 3);
});

test("rate limit: 403 with remaining 0 -> GithubRateLimitError(resetAt from reset header)", async () => {
  const { fetcher } = fakeFetch(() =>
    json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1765000000" }));
  const err = await createGithubClient("tok", fetcher).getRepository("a/b").catch((e) => e);
  assert.ok(err instanceof GithubRateLimitError);
  assert.equal(err.status, 403);
  assert.equal(err.resetAt, 1765000000 * 1000);
});

test("rate limit: 429 retry-after -> resetAt = now + seconds", async () => {
  const { fetcher } = fakeFetch(() => json({ message: "secondary" }, 429, { "retry-after": "30" }));
  const err = await createGithubClient("tok", fetcher, { now: () => 1_000 }).listNotifications("x").catch((e) => e);
  assert.ok(err instanceof GithubRateLimitError);
  assert.equal(err.resetAt, 31_000);
});

test("plain 403 is a GithubApiError, not a rate limit", async () => {
  const { fetcher } = fakeFetch(() => json({ message: "forbidden" }, 403, { "x-ratelimit-remaining": "4000" }));
  const err = await createGithubClient("tok", fetcher).getRepository("a/b").catch((e) => e);
  assert.ok(err instanceof GithubApiError);
  assert.ok(!(err instanceof GithubRateLimitError));
});

test("pagination cap throws instead of truncating", async () => {
  const { fetcher } = fakeFetch(() => json([comment(1)]));
  await assert.rejects(
    createGithubClient("tok", fetcher, { perPage: 1, maxPages: 3 }).listAuthoredComments("a/b", 1, "1"),
    /Pagination limit/,
  );
});

test("a 403 secondary rate limit without headers is still a rate limit, not a permanent failure", async () => {
  const { createGithubClient, GithubRateLimitError } = await import("../../managedAgents/githubClient.js");
  const fetcher = (async () => new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit. Please wait a few minutes." }), { status: 403 })) as typeof fetch;
  const client = createGithubClient("ghu_x", fetcher, { now: () => 1_000 });
  await assert.rejects(client.postIssueComment("OpenHands/software-agent-sdk", 5, "hi"), (e: unknown) => e instanceof GithubRateLimitError && e.resetAt === 61_000);
});
