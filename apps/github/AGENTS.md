# GitHub ingress

This Cloudflare Worker verifies GitHub webhooks, applies ingress allowlists, queues work, and polls
notifications for mentions. It forwards accepted work to the product host's durable relay.

- Worker client: `src/agentServerClient.ts`
- Shared HTTP handoff: `src/shared/webhookRelay.ts` at the repository root
- Host intake and delivery: `apps/relay-server/src/webhookBridges.ts`
- Worker config: `wrangler.toml`

The Worker needs `GITHUB_WEBHOOK_SECRET`, `SMOLPAWS_RELAY_SERVER_URL`, and
`SMOLPAWS_RELAY_SERVER_API_KEY`. `GITHUB_USER_TOKEN` enables notification polling.
The host needs `GITHUB_USER_TOKEN` for notification-origin replies, or `GITHUB_APP_ID` plus
`GITHUB_APP_PRIVATE_KEY` for webhook installation replies. Installation identity comes from the
verified webhook; credentials never enter the intake payload or relay database.

The Worker acknowledges its Cloudflare queue only after the host returns 202 with `accepted: true`.
It does not poll conversation completion or post comments. The host's DeliveryDispatcher owns sends
and parks uncertain deliveries instead of blindly repeating them.

```sh
npm run github:dev
npm run github:test
npm run typecheck --prefix apps/github
```

The local host is `http://127.0.0.1:8790` (`npm run relay-server:start`). Configure an authenticated
reachable host URL for a deployed Worker; do not deploy or enable ingress without authorization.
`npm run github:deploy` deploys the Worker when explicitly requested.

## Mention router (`@smolpaws codex …` / `@smolpaws claude …`)

`src/managedAgents/` routes these commands to the OpenAI Agents API (Codex) and Claude Managed
Agents (Claude) and posts the result as SmolPaws.

- Intake: the minute cron scans mention-notification threads (`intake.ts`), parses real mention
  tokens (`mentions.ts`), authorizes by enyst's immutable author id and writes a D1 row (`ledger.ts`).
  A router command that intake takes never reaches the relay host; plain `@smolpaws` mentions
  still do. Intake takes a command only when the router is bound, intake is on, the repository is
  allowlisted and the item was created at or after activation (`routerOwnsMention`, which the
  webhook and the notification poller both use). Anything else, including text such as
  `@smolpaws codex …`, goes to the relay host as an ordinary mention.
- SmolPaws asks directly through `ask_codex` / `ask_claude` (`apps/relay-server/src/routerTools.ts`)
  → authenticated `POST /router/requests` (`http.ts`), same ledger.
- The same cron advances rows (`lifecycle.ts`): dispatch, observe, R2 run log, outbox publish,
  operator notices. Ambiguous outcomes park as `dispatch_unknown` / `delivery_unknown`.
- Run logs: R2 `runs/{id}/…`, viewer at `/runs/{id}` behind Cloudflare Access (`viewer.ts`).
- Provider API facts and what is unverified: `src/managedAgents/providers/API_NOTES.md`.
- Claude agent and environment as code: `infra/terraform/`.

Bindings: `DB` (D1, `migrations/`), `RUN_LOGS` (R2). Both are opt-in: they are commented out in
`wrangler.toml`, and without them the router is off. Ordinary mention dedupe always uses the Cache
API; binding `DB` changes only the router, not the existing mention path. Configuration
(vars/secrets): `ROUTER_ACTIVATION_TIME` (unset = intake off), `ROUTER_INTAKE_ENABLED`,
`ROUTER_PUBLISH_ENABLED`, `ROUTER_CLAUDE_ENABLED`, `ROUTER_CODEX_ENABLED`, `ROUTER_ALLOWED_REPO_IDS`,
`ROUTER_REQUESTER_GITHUB_IDS`, `ROUTER_AGENT_GITHUB_ID`, `ROUTER_OPERATOR_ISSUE` (`owner/repo#n`),
`ROUTER_SERVICE_TOKENS` (JSON principal → sha256 of token), `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`,
`ACCESS_ALLOWED_EMAILS`, plus provider settings in `src/managedAgents/providers/index.ts`.
`ROUTER_DAILY_LIMIT`, `ROUTER_MAX_CONCURRENT` and `ROUTER_WATCHDOG_MINUTES` must be positive whole
numbers when set; a malformed value keeps intake off. Requests come from comments, inline review
comments and issue/PR bodies that were never edited; review summaries are refused with a status
comment, because REST cannot show whether someone else edited them.

```sh
npm test --prefix apps/github            # unit + module tests (real D1/R2 via Miniflare)
npm run test:e2e --prefix apps/github    # bundled Worker in workerd, fake GitHub and providers
```

Live proof against the real provider APIs is a separate, manual default-branch workflow
(`.github/workflows/mention-router-live.yml`, LLM environment; the job only starts for Engel's
GitHub id). It does not run pull request code with provider keys. Each provider must return the
expected SHA-256 digest. The sanitized result goes to the workflow run summary, not GitHub comments.
