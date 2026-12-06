// Live proof: the same bundled Worker, D1, R2 and cron as the end-to-end test, but the
// provider traffic goes to the REAL Claude Managed Agents and OpenAI Agents APIs.
// GitHub stays a fake (no real comments are posted anywhere).
//
// Runs only when ROUTER_LIVE=1. Providers without a key are reported as not run.
//   ANTHROPIC_API_KEY             → Claude (an agent + environment are created for the run)
//   OPENAI_API_KEY                → Codex (OPENAI_AGENTS_MODEL, default below)
//   ROUTER_LIVE_OUT               → directory for the sanitized summary (default artifacts/router-live)
//
// Writes summary.md and summary.json with request states, replies, session ids, event
// type counts and usage. Never writes keys; every string passes the router's scrubber.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { scrubSecrets } from '../../managedAgents/transcripts.js';
import { ENYST, SDK, SDK_ID, STRANGER, bundleWorker, startWorld, type World } from '../e2e/world.js';

const LIVE = process.env.ROUTER_LIVE === '1';
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY?.trim();
const OPENAI_KEY = process.env.OPENAI_API_KEY?.trim();
const OPENAI_MODEL = process.env.OPENAI_AGENTS_MODEL?.trim() || 'gpt-6-astra';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL?.trim() || 'claude-opus-5-5';
const OUT = process.env.ROUTER_LIVE_OUT ?? 'artifacts/router-live';
const DEADLINE_MS = Number(process.env.ROUTER_LIVE_DEADLINE_MS ?? 12 * 60_000);
const ANTHROPIC_HEADERS = () => ({
  'content-type': 'application/json',
  'x-api-key': ANTHROPIC_KEY!,
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'managed-agents-2026-04-01',
});

const MARK = `router-live-${Date.now().toString(36)}`;
// The prompt holds only the input; the SHA-256 digest appears in the reply only if a tool computed it.
const TASK = (provider: string) =>
  `Live check for the ${provider} route. In your sandbox, run the shell command ` +
  `\`python3 -c "import hashlib; print(hashlib.sha256(b'${MARK}-${provider}').hexdigest())"\` ` +
  'and reply with exactly what it printed, then one sentence saying which tool you used. Do not ask questions.';
const EXPECTED_DIGEST = (provider: string) => createHash('sha256').update(`${MARK}-${provider}`).digest('hex');

async function anthropic(path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.anthropic.com${path}`, { method: 'POST', headers: ANTHROPIC_HEADERS(), body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`POST ${path} → ${res.status}: ${JSON.stringify(scrubSecrets(json)).slice(0, 500)}`);
  return json;
}

/** One-time Claude setup for the run: an environment and a pinned agent (left in place, not archived). */
async function createClaudeAgent(): Promise<{ agentId: string; version: string; environmentId: string }> {
  const env = await anthropic('/v1/environments', {
    name: `smolpaws-router-live-${MARK}`,
    config: { type: 'cloud', networking: { type: 'limited', allow_package_managers: true, allow_mcp_servers: false } },
  });
  const agent = await anthropic('/v1/agents', {
    name: `smolpaws-router-live-${MARK}`,
    model: CLAUDE_MODEL,
    system: 'You answer GitHub review requests routed by SmolPaws. Work in the sandbox, report what you ran and what it printed. Never push or post anywhere.',
    tools: [{
      type: 'agent_toolset_20260401',
      // The sandbox holds no credentials and only reaches package managers; nobody is
      // watching a live check to approve paused calls.
      default_config: { permission_policy: { type: 'always_allow' } },
      configs: [{ name: 'web_fetch', enabled: false }, { name: 'web_search', enabled: false }],
    }],
  });
  return { agentId: String(agent.id), version: String(agent.version ?? 1), environmentId: String(env.id) };
}

describe('mention router LIVE against the real provider APIs', { skip: !LIVE && 'set ROUTER_LIVE=1' }, () => {
  let world: World;
  const summary: Record<string, unknown> = { mark: MARK, startedAt: new Date().toISOString(), providers: {} };
  const providers: Array<'claude' | 'codex'> = [];

  before(async () => {
    const bindings: Record<string, string> = {
      ROUTER_CLAUDE_ENABLED: ANTHROPIC_KEY ? 'true' : 'false',
      ROUTER_CODEX_ENABLED: OPENAI_KEY ? 'true' : 'false',
      ROUTER_OBSERVE_INTERVAL_MS: '0',
      ROUTER_WATCHDOG_MINUTES: String(Math.ceil(DEADLINE_MS / 60_000)),
      // The fakes' keys are replaced by the real ones (or blanked so the provider is unconfigured).
      ANTHROPIC_API_KEY: ANTHROPIC_KEY ?? '',
      OPENAI_API_KEY: OPENAI_KEY ?? '',
      OPENAI_AGENTS_MODEL: OPENAI_MODEL,
      CLAUDE_MOUNT_REPOSITORY: 'false',
    };
    if (ANTHROPIC_KEY) {
      let claude: Awaited<ReturnType<typeof createClaudeAgent>> | undefined;
      try {
        claude = await createClaudeAgent();
      } catch (error) {
        // Recorded, and the other provider still runs; the test fails on it at the end.
        summary.setupError = `Claude agent/environment setup failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (claude) {
        Object.assign(bindings, { CLAUDE_AGENT_ID: claude.agentId, CLAUDE_AGENT_VERSION: claude.version, CLAUDE_ENVIRONMENT_ID: claude.environmentId });
        (summary.providers as Record<string, unknown>).claudeSetup = { agentId: claude.agentId, version: claude.version, environmentId: claude.environmentId };
        providers.push('claude');
      } else {
        bindings.ROUTER_CLAUDE_ENABLED = 'false';
      }
    }
    if (OPENAI_KEY) providers.push('codex');
    summary.providersRun = providers;
    summary.providersNotRun = (['claude', 'codex'] as const)
      .filter((p) => !providers.includes(p) && !(p === 'claude' && summary.setupError))
      .map((p) => `${p}: no API key in this environment`);

    world = await startWorld(bundleWorker(), mkdtempSync(join(tmpdir(), 'router-live-')), undefined, undefined, { liveProviders: true, bindings });
    world.github.addRepo(SDK, SDK_ID);
    world.github.addThread(SDK, { number: 4242, title: 'Router live check', user: STRANGER, isPull: true, headSha: '0000000000000000000000000000000000000000' });
    world.github.addThread(SDK, { number: 7, title: 'Router operator notices', user: ENYST, isPull: false });
  });

  after(async () => {
    summary.finishedAt = new Date().toISOString();
    mkdirSync(OUT, { recursive: true });
    const clean = scrubSecrets(summary);
    writeFileSync(join(OUT, 'summary.json'), JSON.stringify(clean, null, 2));
    writeFileSync(join(OUT, 'summary.md'), renderMarkdown(clean as Record<string, unknown>));
    await world?.mf.dispose();
  });

  test('every configured provider: @smolpaws command → real session → delivered reply with its run log', { timeout: DEADLINE_MS + 120_000 }, async () => {
    assert.ok(providers.length > 0, 'no provider keys: nothing to prove live');
    for (const p of providers) world.github.comment(SDK, 4242, ENYST, `@smolpaws ${p} ${TASK(p)}`);

    const deadline = Date.now() + DEADLINE_MS;
    let rows: Array<Record<string, unknown>> = [];
    let ticks = 0;
    while (Date.now() < deadline) {
      await world.cron();
      ticks++;
      rows = await world.rows();
      if (rows.length === providers.length && rows.every((r) => !['accepted', 'dispatching', 'running', 'result_ready', 'publishing'].includes(String(r.state)))) break;
      await new Promise((r) => setTimeout(r, 10_000));
    }
    summary.ticks = ticks;

    const replies = world.github.authoredComments(SDK, 4242);
    const operator = world.github.authoredComments(SDK, 7);
    summary.operatorNotices = operator.map((c) => c.body);
    for (const row of rows) {
      const log = await world.logs.get(`runs/${row.id}/events.jsonl`);
      const chunks = await world.logs.list({ prefix: `runs/${row.id}/chunks/` });
      const events = log ? (await log.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type?: string }) : [];
      const types: Record<string, number> = {};
      for (const e of events) types[String(e.type ?? 'unknown')] = (types[String(e.type ?? 'unknown')] ?? 0) + 1;
      const reply = replies.find((c) => c.id === Number(row.reply_comment_id));
      (summary.providers as Record<string, unknown>)[String(row.provider)] = {
        requestId: row.id,
        state: row.state,
        stateReason: row.state_reason,
        model: row.provider_model,
        sessionId: row.provider_session_id,
        usage: row.usage_json ? JSON.parse(String(row.usage_json)) : null,
        runLog: { key: log ? `runs/${row.id}/events.jsonl` : null, events: events.length, pendingChunks: chunks.objects.length, eventTypes: types },
        reply: reply?.body ?? null,
        expectedDigest: EXPECTED_DIGEST(String(row.provider)),
        digestInReply: Boolean(reply?.body.includes(EXPECTED_DIGEST(String(row.provider)))),
      };
    }

    for (const p of providers) {
      const row = rows.find((r) => r.provider === p);
      assert.ok(row, `${p}: a request row exists`);
      assert.equal(row.state, 'delivered', `${p}: delivered (was ${row.state}: ${row.state_reason})`);
      const reply = replies.find((c) => c.id === Number(row.reply_comment_id));
      assert.ok(reply, `${p}: reply posted`);
      assert.ok(reply.body.includes(EXPECTED_DIGEST(p)), `${p}: the reply carries a digest only a command run in the sandbox could produce`);
      assert.doesNotMatch(reply.body, /@smolpaws/i);
      const info = (summary.providers as Record<string, { runLog: { events: number } }>)[p];
      assert.ok(info.runLog.events >= 3, `${p}: run log captured (${info.runLog.events} events)`);
    }
    assert.ok(!summary.setupError, String(summary.setupError));
  });
});

function renderMarkdown(s: Record<string, unknown>): string {
  const lines = [`## Mention router live check \`${s.mark}\``, '', `Started ${s.startedAt}, finished ${s.finishedAt}, ${s.ticks ?? 0} cron ticks.`, ''];
  if (s.setupError) lines.push(`**Setup failed:** ${String(s.setupError)}`, '');
  for (const note of (s.providersNotRun as string[] | undefined) ?? []) lines.push(`- Not run: ${note}`);
  if (s.setupError) lines.push('- Not run: claude (setup failed, above)');
  if (s.providersRun) lines.push(`- Providers run: ${(s.providersRun as string[]).join(', ') || 'none'}`);
  const providers = (s.providers ?? {}) as Record<string, Record<string, unknown>>;
  for (const p of ['claude', 'codex']) {
    const info = providers[p];
    if (!info) continue;
    const log = info.runLog as { events: number; eventTypes: Record<string, number> };
    lines.push('', `### ${p === 'claude' ? 'Claude (Managed Agents)' : 'Codex (OpenAI Agents API)'}`, '',
      `- State: **${info.state}**${info.stateReason ? ` (${info.stateReason})` : ''}`,
      `- Model: \`${info.model}\` · session \`${info.sessionId}\``,
      `- Computed digest in reply: **${info.digestInReply ? 'yes' : 'no'}** (expected \`${info.expectedDigest}\`)`,
      `- Run log: ${log.events} events · ${Object.entries(log.eventTypes).map(([k, v]) => `${k}×${v}`).join(', ')}`,
      `- Usage: \`${JSON.stringify(info.usage)}\``, '', '<details><summary>Reply as it would be posted</summary>', '', '```markdown', String(info.reply ?? '(none)'), '```', '</details>');
  }
  if ((s.operatorNotices as string[] | undefined)?.length) lines.push('', `Operator notices: ${(s.operatorNotices as string[]).length}`);
  return lines.join('\n') + '\n';
}
