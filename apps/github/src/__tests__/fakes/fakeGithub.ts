// A stateful fake of the GitHub REST endpoints the Worker uses: issues, pulls,
// comments, review comments, reviews, notifications (created on @smolpaws mentions,
// like GitHub does) and mark-as-read. Exposed as a fetch function.

type User = { login: string; id: number };
interface Comment { id: number; body: string; user: User; created_at: string; updated_at: string; html_url: string; issue_url: string; url: string }
interface Review { id: number; body: string; user: User; state: string; submitted_at: string; html_url: string }
interface Thread {
  number: number; title: string; body: string; user: User; isPull: boolean; headSha: string | null;
  created_at: string; updated_at: string; comments: Comment[]; reviewComments: Comment[]; reviews: Review[];
}
interface Repo { id: number; full_name: string; threads: Map<number, Thread> }
interface Notification { id: string; reason: string; unread: boolean; updated_at: string; last_read_at: string | null; repo: Repo; thread: Thread; latestCommentId: number | null }

export interface RecordedGithubRequest { method: string; url: string; auth: string | null; body?: unknown }

export function createFakeGithub(opts: { agentLogin?: string; agentId?: number; token?: string; now?: () => number } = {}) {
  const agentLogin = opts.agentLogin ?? 'smolpaws';
  const agentId = opts.agentId ?? 900001;
  const token = opts.token ?? 'ghu_fake_smolpaws_token_0000000000';
  const now = opts.now ?? (() => Date.now());
  const repos = new Map<string, Repo>();
  const notifications = new Map<string, Notification>();
  const requests: RecordedGithubRequest[] = [];
  let seq = 5_000_000;
  const iso = () => new Date(now()).toISOString();
  const api = (path: string) => `https://api.github.com${path}`;

  function addRepo(fullName: string, id: number): Repo {
    const repo = { id, full_name: fullName, threads: new Map() };
    repos.set(fullName.toLowerCase(), repo);
    return repo;
  }
  function addThread(fullName: string, t: { number: number; title: string; body?: string; user: User; isPull: boolean; headSha?: string }): Thread {
    const repo = repos.get(fullName.toLowerCase())!;
    const thread: Thread = { number: t.number, title: t.title, body: t.body ?? '', user: t.user, isPull: t.isPull, headSha: t.headSha ?? null, created_at: iso(), updated_at: iso(), comments: [], reviewComments: [], reviews: [] };
    repo.threads.set(t.number, thread);
    return thread;
  }
  function notify(repo: Repo, thread: Thread, body: string, commentId: number | null, author: User) {
    if (author.id === agentId) return;
    if (!new RegExp(`@${agentLogin}\\b`, 'i').test(body)) return;
    const id = String(4_000_000 + repo.id % 1000 * 1000 + thread.number);
    const existing = notifications.get(id);
    notifications.set(id, { id, reason: 'mention', unread: true, updated_at: iso(), last_read_at: existing?.last_read_at ?? null, repo, thread, latestCommentId: commentId });
  }
  function comment(fullName: string, number: number, user: User, body: string): Comment {
    const repo = repos.get(fullName.toLowerCase())!;
    const thread = repo.threads.get(number)!;
    const id = ++seq;
    const c: Comment = { id, body, user, created_at: iso(), updated_at: iso(), html_url: `https://github.com/${repo.full_name}/${thread.isPull ? 'pull' : 'issues'}/${number}#issuecomment-${id}`, issue_url: api(`/repos/${repo.full_name}/issues/${number}`), url: api(`/repos/${repo.full_name}/issues/comments/${id}`) };
    thread.comments.push(c);
    thread.updated_at = iso();
    notify(repo, thread, body, id, user);
    return c;
  }
  function review(fullName: string, number: number, user: User, body: string): Review {
    const repo = repos.get(fullName.toLowerCase())!;
    const thread = repo.threads.get(number)!;
    const r: Review = { id: ++seq, body, user, state: 'COMMENTED', submitted_at: iso(), html_url: `https://github.com/${repo.full_name}/pull/${number}#pullrequestreview-${seq}` };
    thread.reviews.push(r);
    notify(repo, thread, body, null, user);
    return r;
  }
  /** Someone (anyone with write access) edits a comment; GitHub notifies new mentions. */
  function editComment(fullName: string, number: number, id: number, body: string, editor: User) {
    const repo = repos.get(fullName.toLowerCase())!;
    const thread = repo.threads.get(number)!;
    const c = thread.comments.find((x) => x.id === id)!;
    c.body = body;
    c.updated_at = new Date(Math.max(now(), Date.parse(c.created_at) + 60_000)).toISOString();
    notify(repo, thread, body, id, editor);
  }
  function deleteComment(fullName: string, number: number, id: number) {
    const thread = repos.get(fullName.toLowerCase())!.threads.get(number)!;
    thread.comments = thread.comments.filter((c) => c.id !== id);
  }

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' } });
  function page<T>(items: T[], url: URL): T[] {
    const per = Number(url.searchParams.get('per_page') ?? 30);
    const p = Number(url.searchParams.get('page') ?? 1);
    return items.slice((p - 1) * per, p * per);
  }
  function since<T extends { updated_at?: string; submitted_at?: string }>(items: T[], url: URL): T[] {
    const s = url.searchParams.get('since');
    return s ? items.filter((i) => Date.parse(i.updated_at ?? i.submitted_at ?? '') >= Date.parse(s)) : items;
  }
  const issueJson = (repo: Repo, t: Thread) => ({ number: t.number, title: t.title, body: t.body, user: t.user, created_at: t.created_at, updated_at: t.updated_at, html_url: `https://github.com/${repo.full_name}/${t.isPull ? 'pull' : 'issues'}/${t.number}`, ...(t.isPull ? { pull_request: { url: api(`/repos/${repo.full_name}/pulls/${t.number}`) } } : {}) });

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = request.method === 'POST' ? await request.json().catch(() => null) : undefined;
    requests.push({ method: request.method, url: request.url, auth: request.headers.get('authorization'), body });
    if (url.hostname !== 'api.github.com') return json(404, { message: 'not github' });
    if (request.headers.get('authorization') !== `Bearer ${token}` && request.headers.get('authorization') !== `token ${token}`) return json(401, { message: 'Bad credentials' });
    const path = url.pathname;
    let m: RegExpMatchArray | null;
    if (request.method === 'GET' && path === '/notifications') {
      const s = url.searchParams.get('since');
      const all = [...notifications.values()].filter((n) => (url.searchParams.get('all') === 'true' || n.unread) && (!s || Date.parse(n.updated_at) >= Date.parse(s)));
      return json(200, page(all.map((n) => ({
        id: n.id, reason: n.reason, unread: n.unread, updated_at: n.updated_at, last_read_at: n.last_read_at,
        subject: { title: n.thread.title, type: n.thread.isPull ? 'PullRequest' : 'Issue', url: api(`/repos/${n.repo.full_name}/${n.thread.isPull ? 'pulls' : 'issues'}/${n.thread.number}`), latest_comment_url: n.latestCommentId ? api(`/repos/${n.repo.full_name}/issues/comments/${n.latestCommentId}`) : api(`/repos/${n.repo.full_name}/${n.thread.isPull ? 'pulls' : 'issues'}/${n.thread.number}`) },
        repository: { id: n.repo.id, full_name: n.repo.full_name, owner: { login: n.repo.full_name.split('/')[0] } },
      })), url));
    }
    if (request.method === 'PATCH' && (m = path.match(/^\/notifications\/threads\/(\d+)$/))) {
      const n = notifications.get(m[1]);
      if (n) { n.unread = false; n.last_read_at = iso(); }
      return new Response(null, { status: 205 });
    }
    if (request.method === 'GET' && (m = path.match(/^\/repositories\/(\d+)$/))) {
      const r = [...repos.values()].find((x) => x.id === Number(m![1]));
      return r ? json(200, { id: r.id, full_name: r.full_name }) : json(404, { message: 'Not Found' });
    }
    if (!(m = path.match(/^\/repos\/([^/]+\/[^/]+)(\/.*)?$/))) return json(404, { message: 'Not Found' });
    const repo = repos.get(m[1].toLowerCase());
    if (!repo) return json(404, { message: 'Not Found' });
    const rest = m[2] ?? '';
    if (request.method === 'GET' && rest === '') return json(200, { id: repo.id, full_name: repo.full_name });
    if (request.method === 'GET' && (m = rest.match(/^\/issues\/comments\/(\d+)$/))) {
      for (const t of repo.threads.values()) { const c = t.comments.find((x) => x.id === Number(m![1])); if (c) return json(200, c); }
      return json(404, { message: 'Not Found' });
    }
    if (request.method === 'GET' && (m = rest.match(/^\/pulls\/comments\/(\d+)$/))) {
      for (const t of repo.threads.values()) { const c = t.reviewComments.find((x) => x.id === Number(m![1])); if (c) return json(200, c); }
      return json(404, { message: 'Not Found' });
    }
    if ((m = rest.match(/^\/(issues|pulls)\/(\d+)(\/.*)?$/))) {
      const t = repo.threads.get(Number(m[2]));
      if (!t || (m[1] === 'pulls' && !t.isPull)) return json(404, { message: 'Not Found' });
      const sub = m[3] ?? '';
      if (request.method === 'GET' && sub === '') return json(200, m[1] === 'pulls' ? { number: t.number, title: t.title, body: t.body, head: { sha: t.headSha }, user: t.user } : issueJson(repo, t));
      if (m[1] === 'issues' && sub === '/comments') {
        if (request.method === 'POST') {
          const c = comment(repo.full_name, t.number, { login: agentLogin, id: agentId }, String((body as { body?: string })?.body ?? ''));
          return json(201, c);
        }
        return json(200, page(since(t.comments, url), url));
      }
      if (m[1] === 'pulls' && sub === '/comments') return json(200, page(since(t.reviewComments, url), url));
      if (m[1] === 'pulls' && sub === '/reviews') return json(200, page(t.reviews, url));
      if (m[1] === 'pulls' && (m = sub.match(/^\/reviews\/(\d+)$/))) { const r = t.reviews.find((x) => x.id === Number(m![1])); return r ? json(200, r) : json(404, { message: 'Not Found' }); }
    }
    return json(404, { message: `fake has no route for ${request.method} ${path}` });
  }

  return {
    token, agentLogin, agentId, repos, notifications, requests,
    addRepo, addThread, comment, review, deleteComment, editComment,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => handle(input instanceof Request && !init ? input : new Request(input as RequestInfo, init))) as typeof fetch,
    authoredComments: (fullName: string, number: number) => repos.get(fullName.toLowerCase())!.threads.get(number)!.comments.filter((c) => c.user.id === agentId),
  };
}
export type FakeGithub = ReturnType<typeof createFakeGithub>;
