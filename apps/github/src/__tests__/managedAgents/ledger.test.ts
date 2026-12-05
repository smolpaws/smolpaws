import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createWorkerdHarness, type WorkerdHarness } from '../helpers/workerd.js';
import {
  createD1Ledger,
  createD1ReceiptStore,
  createD1ThreadScanStore,
  intakeKeyFor,
  sha256Hex,
} from '../../managedAgents/ledger.js';
import type { AcceptInput, Ledger, RouterPolicy } from '../../managedAgents/types.js';

const REPO = 1043426082;
const ENYST = '6080905';
const AGENT = '999';
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);

function policy(overrides: Partial<RouterPolicy> = {}): RouterPolicy {
  return {
    version: '2026-12-05.1',
    allowedRepoIds: [REPO],
    requesterGithubIds: [ENYST, AGENT],
    agentGithubId: AGENT,
    agentLogin: 'smolpaws',
    servicePrincipals: ['smolpaws-agent'],
    activationTime: 0,
    intakeEnabled: true,
    publishEnabled: true,
    providerEnabled: { claude: true, codex: true },
    maxConcurrent: 2,
    dailyLimit: 20,
    watchdogMs: 20 * 60_000,
    maxRequestBytes: 16 * 1024,
    contextMaxComments: 20,
    contextMaxBytes: 32 * 1024,
    contextPerCommentBytes: 4096,
    scanOverlapMs: 120_000,
    tickBudgetMs: 25_000,
    leaseMs: 60_000,
    logRetentionDays: 90,
    runViewerBaseUrl: 'https://example.test/runs/',
    ...overrides,
  };
}

let nextSource = 1000;
function gh(overrides: Partial<AcceptInput> = {}): AcceptInput {
  return {
    intakeKind: 'github',
    provider: 'codex',
    repoId: REPO,
    repoFullName: 'smolpaws/smolpaws',
    threadNumber: 7,
    threadKind: 'pull',
    surface: 'issue_comment',
    sourceId: nextSource++,
    sourceUrl: 'https://github.com/x',
    requesterKind: 'github_user',
    requesterId: ENYST,
    requesterLogin: 'enyst',
    request: 'please review',
    ...overrides,
  };
}

function direct(overrides: Partial<AcceptInput> = {}): AcceptInput {
  return {
    intakeKind: 'direct',
    provider: 'claude',
    repoId: REPO,
    repoFullName: 'smolpaws/smolpaws',
    threadNumber: 8,
    threadKind: 'issue',
    surface: 'direct',
    requesterKind: 'service',
    requesterId: 'smolpaws-agent',
    clientRequestId: 'c-1',
    request: 'summarize',
    ...overrides,
  };
}

async function budget(h: WorkerdHarness, day: string): Promise<number | null> {
  const row = await h.db.prepare('SELECT admitted FROM router_budget WHERE day = ?').bind(day).first<{ admitted: number }>();
  return row ? row.admitted : null;
}

async function count(h: WorkerdHarness): Promise<number> {
  const row = await h.db.prepare('SELECT COUNT(*) AS n FROM router_requests').first<{ n: number }>();
  return row!.n;
}

async function setState(h: WorkerdHarness, id: string, state: string): Promise<void> {
  await h.db.prepare('UPDATE router_requests SET state = ? WHERE id = ?').bind(state, id).run();
}

async function created(ledger: Ledger, input: AcceptInput, p: RouterPolicy, now: number): Promise<string> {
  const res = await ledger.accept(input, p, now);
  assert.equal(res.status, 'created', JSON.stringify(res));
  return (res as { requestId: string }).requestId;
}

describe('D1 ledger', () => {
  let h: WorkerdHarness;
  let ledger: Ledger;

  before(async () => {
    h = await createWorkerdHarness();
  });
  after(async () => {
    await h?.dispose();
  });
  beforeEach(async () => {
    await h.db.batch([
      h.db.prepare('DELETE FROM router_requests'),
      h.db.prepare('DELETE FROM router_budget'),
      h.db.prepare('DELETE FROM mention_receipts'),
      h.db.prepare('DELETE FROM router_thread_scans'),
    ]);
    ledger = createD1Ledger(h.db);
  });

  test('intake keys and sha256', async () => {
    assert.equal(intakeKeyFor(gh({ sourceId: 5, surface: 'review', provider: 'claude' })), `gh:${REPO}:review:5:claude`);
    assert.equal(intakeKeyFor(direct()), 'direct:smolpaws-agent:c-1:claude');
    assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('every reject reason, with no row and no budget charge', async () => {
    const p = policy();
    const cases: Array<[string, AcceptInput, RouterPolicy]> = [
      ['intake_disabled', gh(), policy({ intakeEnabled: false })],
      ['provider_disabled', gh(), policy({ providerEnabled: { claude: true, codex: false } })],
      ['repo_not_allowed', gh({ repoId: 1 }), p],
      ['requester_not_allowed', gh({ requesterId: '42' }), p],
      ['requester_not_allowed', gh({ requesterId: AGENT }), p], // agent never, even if listed
      ['requester_not_allowed', gh({ requesterKind: 'service', requesterId: 'smolpaws-agent' }), p],
      ['requester_not_allowed', direct({ requesterId: 'intruder' }), p],
      ['requester_not_allowed', direct({ requesterKind: 'github_user', requesterId: ENYST }), p],
      ['request_empty', gh({ request: '  \n\t ' }), p],
      ['request_too_large', gh({ request: 'x'.repeat(16 * 1024 + 1) }), p],
      // 6000 * 3-byte chars = 18000 UTF-8 bytes > 16384, though only 6000 UTF-16 units.
      ['request_too_large', gh({ request: '€'.repeat(6000) }), p],
    ];
    for (const [reason, input, pol] of cases) {
      assert.deepEqual(await ledger.accept(input, pol, T0), { status: 'rejected', reason }, reason);
    }
    assert.equal(await count(h), 0);
    assert.equal(await budget(h, '2026-12-05'), null);

    // Exactly at the byte limit is fine.
    await created(ledger, gh({ request: 'x'.repeat(16 * 1024) }), p, T0);

    // Budget exhaustion.
    await h.db.prepare('UPDATE router_budget SET admitted = 20 WHERE day = ?').bind('2026-12-05').run();
    assert.deepEqual(await ledger.accept(gh(), p, T0), { status: 'rejected', reason: 'daily_budget_exhausted' });
    assert.equal(await count(h), 1);
    assert.equal(await budget(h, '2026-12-05'), 20);
  });

  test('new row shape', async () => {
    const p = policy();
    const input = gh({ sourceId: 77 });
    const id = await created(ledger, input, p, T0);
    const row = (await ledger.get(id))!;
    assert.equal(row.state, 'accepted');
    assert.equal(row.nextAttemptAt, T0);
    assert.equal(row.replyMarker, `<!-- smolpaws-router:run=${id} -->`);
    assert.equal(row.budgetDay, '2026-12-05');
    assert.equal(row.policyVersion, p.version);
    assert.equal(row.intakeKey, intakeKeyFor(input));
    assert.equal(row.contentHash, await sha256Hex(`${input.repoId}\n${input.threadNumber}\n${input.request}`));
    assert.equal(row.contextTruncated, false);
    assert.equal(row.sourceId, 77);
    assert.equal(row.leaseOwner, null);
    assert.equal(row.leaseVersion, 0);
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(await ledger.get('nope'), null);
  });

  test('idempotent github intake; an edit is existing and the frozen body wins', async () => {
    const p = policy();
    const input = gh({ sourceId: 5 });
    const id = await created(ledger, input, p, T0);
    assert.deepEqual(await ledger.accept(input, p, T0 + 1), { status: 'existing', requestId: id });
    assert.deepEqual(await ledger.accept({ ...input, request: 'edited text' }, p, T0 + 2), { status: 'existing', requestId: id });
    assert.equal((await ledger.get(id))!.frozenRequest, 'please review');
    // Same comment, other provider = separate request.
    await created(ledger, { ...input, provider: 'claude' }, p, T0);
    assert.equal(await budget(h, '2026-12-05'), 2);
    assert.equal(await count(h), 2);
  });

  test('existing beats budget exhaustion (retry after the day filled up)', async () => {
    const p = policy({ dailyLimit: 1 });
    const input = gh();
    const id = await created(ledger, input, p, T0);
    assert.deepEqual(await ledger.accept(input, p, T0), { status: 'existing', requestId: id });
    assert.deepEqual(await ledger.accept(gh(), p, T0), { status: 'rejected', reason: 'daily_budget_exhausted' });
    assert.equal(await budget(h, '2026-12-05'), 1);
  });

  test('direct intake: retry is existing, different content is conflict', async () => {
    const p = policy();
    const id = await created(ledger, direct(), p, T0);
    assert.deepEqual(await ledger.accept(direct(), p, T0 + 5), { status: 'existing', requestId: id });
    const conflict = await ledger.accept(direct({ request: 'something else' }), p, T0 + 5);
    assert.equal(conflict.status, 'conflict');
    assert.equal((conflict as { requestId: string }).requestId, id);
    // Same client id and text, but a different destination thread, is also a conflict.
    const moved = await ledger.accept(direct({ threadNumber: 999 }), p, T0 + 6);
    assert.equal(moved.status, 'conflict');
    assert.equal(await budget(h, '2026-12-05'), 1);
    assert.equal((await ledger.getByClientRequest('smolpaws-agent', 'c-1', 'claude'))!.id, id);
    assert.equal(await ledger.getByClientRequest('smolpaws-agent', 'c-1', 'codex'), null);
    assert.equal(await ledger.getByClientRequest('other', 'c-1', 'claude'), null);
  });

  test('budget reservation is atomic under concurrency', async () => {
    const p = policy({ dailyLimit: 20 });
    const results = await Promise.all(Array.from({ length: 30 }, () => ledger.accept(gh(), p, T0)));
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 'created').length, 20);
    assert.equal(results.filter((r) => r.status === 'rejected' && r.reason === 'daily_budget_exhausted').length, 10);
    assert.equal(await count(h), 20);
    assert.equal(await budget(h, '2026-12-05'), 20);
  });

  test('parallel identical accepts create once and charge once', async () => {
    const p = policy();
    const input = gh({ sourceId: 4242 });
    const results = await Promise.all(Array.from({ length: 10 }, () => ledger.accept(input, p, T0)));
    const createdRes = results.filter((r) => r.status === 'created');
    assert.equal(createdRes.length, 1);
    const id = (createdRes[0] as { requestId: string }).requestId;
    for (const r of results) assert.equal((r as { requestId: string }).requestId, id);
    assert.equal(await count(h), 1);
    assert.equal(await budget(h, '2026-12-05'), 1);

    const directs = await Promise.all(Array.from({ length: 10 }, () => ledger.accept(direct({ clientRequestId: 'par' }), p, T0)));
    assert.equal(directs.filter((r) => r.status === 'created').length, 1);
    assert.equal(directs.filter((r) => r.status === 'existing').length, 9);
    assert.equal(await budget(h, '2026-12-05'), 2);
  });

  test('budget is per UTC day and rolls over at midnight UTC', async () => {
    const p = policy({ dailyLimit: 2 });
    const lateDay = Date.UTC(2026, 11, 5, 23, 59, 59, 999);
    const nextDay = Date.UTC(2026, 11, 6, 0, 0, 0, 0);
    await created(ledger, gh(), p, lateDay);
    await created(ledger, gh(), p, lateDay);
    assert.deepEqual(await ledger.accept(gh(), p, lateDay), { status: 'rejected', reason: 'daily_budget_exhausted' });
    const id = await created(ledger, gh(), p, nextDay);
    assert.equal((await ledger.get(id))!.budgetDay, '2026-12-06');
    assert.equal(await budget(h, '2026-12-05'), 2);
    assert.equal(await budget(h, '2026-12-06'), 1);
  });

  test('claimDue respects due time, oldest first, and maxConcurrent', async () => {
    const p = policy({ maxConcurrent: 2 });
    // Four requests on four different threads.
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await created(ledger, gh({ threadNumber: 100 + i }), p, T0 + i));
    // Not yet due.
    assert.equal((await ledger.claimDue('A', T0 - 1, 60_000, 10, p)).length, 0);

    const first = await ledger.claimDue('A', T0 + 10, 60_000, 10, p);
    assert.deepEqual(first.map((c) => c.row.id), ids.slice(0, 2));
    for (const c of first) {
      assert.equal(c.lease.owner, 'A');
      assert.equal(c.lease.version, 1);
      const row = (await ledger.get(c.row.id))!;
      assert.equal(row.leaseOwner, 'A');
      assert.equal(row.leaseExpiresAt, T0 + 10 + 60_000);
      assert.equal(row.leaseVersion, 1);
    }
    // Another tick: the two leased accepted rows count as entering dispatch.
    assert.equal((await ledger.claimDue('B', T0 + 20, 60_000, 10, p)).length, 0);

    // Move one to running and release it; still 2 in flight -> nothing new.
    const adv = await ledger.advance(first[0].lease, { state: 'running', dispatchedAt: T0 + 30 }, T0 + 30);
    assert.ok(adv.ok);
    assert.ok(await ledger.release(adv.lease));
    // The running row is itself claimable (active, lease free); accepted ones are not.
    const second = await ledger.claimDue('B', T0 + 40, 60_000, 10, p);
    assert.deepEqual(second.map((c) => c.row.id), [ids[0]]);

    // Finish the running row: one slot opens.
    const done = await ledger.advance(second[0].lease, { state: 'delivered', completedAt: T0 + 50 }, T0 + 50);
    assert.ok(done.ok);
    const third = await ledger.claimDue('C', T0 + 60, 60_000, 10, p);
    assert.deepEqual(third.map((c) => c.row.id), [ids[2]]);

    // limit is respected.
    await h.db.prepare("UPDATE router_requests SET state = 'delivered'").run();
    for (let i = 0; i < 3; i++) await created(ledger, gh({ threadNumber: 200 + i }), p, T0 + 100);
    assert.equal((await ledger.claimDue('D', T0 + 200, 60_000, 1, p)).length, 1);
  });

  test('concurrent ticks cannot exceed maxConcurrent', async () => {
    const p = policy({ maxConcurrent: 2 });
    for (let i = 0; i < 8; i++) await created(ledger, gh({ threadNumber: 300 + i }), p, T0 + i);
    const ticks = await Promise.all(['t1', 't2', 't3', 't4'].map((o) => ledger.claimDue(o, T0 + 100, 60_000, 10, p)));
    const all = ticks.flat();
    assert.equal(all.length, 2);
    assert.equal(new Set(all.map((c) => c.row.id)).size, 2);
  });

  test('one active request per (thread, provider), FIFO', async () => {
    const p = policy({ maxConcurrent: 10 });
    const a1 = await created(ledger, gh({ threadNumber: 9, provider: 'codex' }), p, T0);
    const a2 = await created(ledger, gh({ threadNumber: 9, provider: 'codex' }), p, T0 + 1);
    const b1 = await created(ledger, gh({ threadNumber: 9, provider: 'claude' }), p, T0 + 2);
    const c1 = await created(ledger, gh({ threadNumber: 10, provider: 'codex' }), p, T0 + 3);

    const claims = await ledger.claimDue('A', T0 + 10, 60_000, 10, p);
    assert.deepEqual(claims.map((c) => c.row.id).sort(), [a1, b1, c1].sort());

    // a1 dispatched and released; a2 still waits behind it.
    const a1c = claims.find((c) => c.row.id === a1)!;
    const moved = await ledger.advance(a1c.lease, { state: 'running' }, T0 + 20);
    await ledger.release(moved.lease);
    let next = await ledger.claimDue('B', T0 + 30, 60_000, 10, p);
    assert.deepEqual(next.map((c) => c.row.id), [a1]);

    // dispatch_unknown waits for a human, but does not hold the thread: a2 proceeds.
    await ledger.advance(next[0].lease, { state: 'dispatch_unknown' }, T0 + 40);
    next = await ledger.claimDue('C', T0 + 50, 60_000, 10, p);
    assert.deepEqual(next.map((c) => c.row.id), [a2]);
    assert.deepEqual((await ledger.listForThread(REPO, 9)).map((r) => r.id), [a1, a2, b1]);
  });

  test('result_ready and publishing rows do not use concurrency slots (shadow mode cannot starve dispatch)', async () => {
    const p = policy({ maxConcurrent: 1 });
    const r1 = await created(ledger, gh({ threadNumber: 500 }), p, T0);
    await setState(h, r1, 'result_ready');
    const r2 = await created(ledger, gh({ threadNumber: 501 }), p, T0 + 1);
    await setState(h, r2, 'publishing');
    const fresh = await created(ledger, gh({ threadNumber: 502 }), p, T0 + 2);
    await h.db.prepare("UPDATE router_requests SET next_attempt_at = ? WHERE id IN (?, ?)").bind(T0 + 10_000_000, r1, r2).run();
    const claims = await ledger.claimDue('S', T0 + 10, 60_000, 10, p);
    assert.deepEqual(claims.map((c) => c.row.id), [fresh]);
  });

  test('a stale lease cannot overwrite newer progress', async () => {
    const p = policy();
    const id = await created(ledger, gh(), p, T0);
    const [a] = await ledger.claimDue('A', T0, 1_000, 10, p);
    assert.ok(a);
    // A's lease expires; B reclaims.
    assert.equal((await ledger.claimDue('B', T0 + 500, 1_000, 10, p)).length, 0, 'live lease is not reclaimable');
    const [b] = await ledger.claimDue('B', T0 + 1_000, 1_000, 10, p);
    assert.ok(b);
    assert.equal(b.lease.version, 2);
    const bAdv = await ledger.advance(b.lease, { state: 'dispatching', attempts: 1 }, T0 + 1_100);
    assert.ok(bAdv.ok);
    assert.equal(bAdv.lease.version, 3);
    const snapshot = await ledger.get(id);

    const aAdv = await ledger.advance(a.lease, { state: 'failed', stateReason: 'stale' }, T0 + 1_200);
    assert.equal(aAdv.ok, false);
    assert.deepEqual(aAdv.lease, a.lease);
    assert.equal(await ledger.release(a.lease), false);
    // B's pre-advance lease is also stale now.
    assert.equal((await ledger.advance(b.lease, { attempts: 9 }, T0 + 1_300)).ok, false);
    assert.deepEqual(await ledger.get(id), snapshot);
    assert.equal(snapshot!.state, 'dispatching');
    assert.equal(snapshot!.leaseOwner, 'B');
    assert.equal(snapshot!.updatedAt, T0 + 1_100);
  });

  test('advance maps every patch field; release frees the row', async () => {
    const p = policy();
    const id = await created(ledger, gh(), p, T0);
    const [c] = await ledger.claimDue('A', T0, 60_000, 10, p);
    const res = await ledger.advance(
      c.lease,
      {
        state: 'result_ready',
        stateReason: 'ok',
        contextSnapshot: 'ctx',
        contextTruncated: true,
        targetSha: 'abc',
        providerSessionId: 'sess',
        providerModel: 'm',
        logKey: 'logs/x',
        logCursor: 'cur',
        logBytes: 12,
        resultKind: 'answer',
        resultText: 'hi',
        usageJson: '{}',
        attempts: 2,
        nextAttemptAt: T0 + 5,
        watchdogAt: T0 + 6,
        replyBody: 'body',
        replyCommentId: 55,
        replyUrl: 'u',
        operatorNotified: null,
        dispatchedAt: T0 + 1,
        completedAt: T0 + 2,
      },
      T0 + 3,
    );
    assert.ok(res.ok);
    const row = (await ledger.get(id))!;
    assert.equal(row.state, 'result_ready');
    assert.equal(row.contextTruncated, true);
    assert.equal(row.logBytes, 12);
    assert.equal(row.replyCommentId, 55);
    assert.equal(row.completedAt, T0 + 2);
    assert.equal(row.updatedAt, T0 + 3);
    assert.equal(row.leaseVersion, 2);
    assert.equal(row.leaseOwner, 'A');

    // Unknown keys are ignored (allow-list), not turned into SQL.
    const weird = await ledger.advance(res.lease, { 'state = 1; --': 'x' } as never, T0 + 4);
    assert.ok(weird.ok);

    assert.ok(await ledger.release(weird.lease));
    const released = (await ledger.get(id))!;
    assert.equal(released.leaseOwner, null);
    assert.equal(released.leaseExpiresAt, null);
    assert.equal(released.leaseVersion, weird.lease.version);
    // Not due yet until nextAttemptAt.
    assert.equal((await ledger.claimDue('B', T0 + 4, 60_000, 10, p)).length, 0);
    assert.equal((await ledger.claimDue('B', T0 + 5, 60_000, 10, p)).length, 1);
  });

  test('missed tick: an expired lease is reclaimed by the next tick', async () => {
    const p = policy();
    const id = await created(ledger, gh(), p, T0);
    const [a] = await ledger.claimDue('tick-1', T0, 60_000, 10, p);
    const r = await ledger.advance(a.lease, { state: 'running', nextAttemptAt: T0 + 1_000 }, T0 + 10);
    assert.ok(r.ok);
    // tick-1 dies without release. Next tick before expiry: nothing.
    assert.equal((await ledger.claimDue('tick-2', T0 + 30_000, 60_000, 10, p)).length, 0);
    // Several ticks missed; after expiry the row is picked up again.
    const [b] = await ledger.claimDue('tick-5', T0 + 300_000, 60_000, 10, p);
    assert.equal(b.row.id, id);
    assert.equal(b.row.state, 'running');
    assert.equal(b.lease.owner, 'tick-5');
    assert.ok((await ledger.advance(b.lease, { state: 'result_ready' }, T0 + 300_001)).ok);
  });

  test('terminal and operator states are never claimed', async () => {
    const p = policy();
    for (const state of ['delivered', 'failed', 'canceled', 'awaiting_action', 'budget_paused', 'dispatch_unknown', 'delivery_unknown']) {
      const id = await created(ledger, gh({ threadNumber: 500 }), p, T0);
      await setState(h, id, state);
    }
    assert.equal((await ledger.claimDue('A', T0 + 1, 60_000, 10, p)).length, 0);
  });

  test('operator notices: selected once per state', async () => {
    const p = policy();
    const du = await created(ledger, gh(), p, T0);
    const bp = await created(ledger, gh(), p, T0 + 1);
    const ok = await created(ledger, gh(), p, T0 + 2);
    await h.db.prepare('UPDATE router_requests SET updated_at = created_at').run();
    await setState(h, du, 'dispatch_unknown');
    await setState(h, bp, 'budget_paused');
    await setState(h, ok, 'failed');

    assert.deepEqual((await ledger.pendingOperatorNotices(10)).map((r) => r.id), [du, bp]);
    assert.deepEqual((await ledger.pendingOperatorNotices(1)).map((r) => r.id), [du]);
    assert.equal(await ledger.markOperatorNotified(du, 'dispatch_unknown', null), true);
    // A second claimant (concurrent tick) loses the compare-and-set.
    assert.equal(await ledger.markOperatorNotified(du, 'dispatch_unknown', null), false);
    assert.deepEqual((await ledger.pendingOperatorNotices(10)).map((r) => r.id), [bp]);
    // A new operator state for the same row is noticed again.
    await setState(h, du, 'delivery_unknown');
    assert.deepEqual((await ledger.pendingOperatorNotices(10)).map((r) => r.id).sort(), [du, bp].sort());
    assert.equal((await ledger.get(du))!.operatorNotified, 'dispatch_unknown');
  });

  test('receipts: first record inserts, second does not', async () => {
    const receipts = createD1ReceiptStore(h.db);
    assert.equal(await receipts.has('comment:1'), false);
    assert.equal(await receipts.record('comment:1', 'mention', T0), true);
    assert.equal(await receipts.record('comment:1', 'mention', T0 + 1), false);
    assert.equal(await receipts.has('comment:1'), true);
    const both = await Promise.all(Array.from({ length: 5 }, () => receipts.record('notification:x', 'notification', T0)));
    assert.equal(both.filter(Boolean).length, 1);
  });

  test('thread scan store upserts', async () => {
    const scans = createD1ThreadScanStore(h.db);
    assert.equal(await scans.getLastScanned(REPO, 1), null);
    await scans.setLastScanned(REPO, 1, T0);
    assert.equal(await scans.getLastScanned(REPO, 1), T0);
    await scans.setLastScanned(REPO, 1, T0 + 5);
    assert.equal(await scans.getLastScanned(REPO, 1), T0 + 5);
    assert.equal(await scans.getLastScanned(REPO, 2), null);
  });
});
