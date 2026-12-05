# Provider API notes (fetched 2026-12-05)

These notes back `claudeManaged.ts`, `openaiAgents.ts` and the fakes in
`src/__tests__/fakes/fakeProviders.ts`. Every fact names the page it came from.
**UNVERIFIED** marks a gap in the docs; the code isolates each one behind a named
constant or a comment. No API keys were available, so nothing here was checked
against a live account. Run the plan's preflight before enabling either provider.

## Claude Managed Agents

Sources (Markdown versions, fetched with `curl <url>.md`):
- S1 https://platform.claude.com/docs/en/managed-agents/sessions
- S2 https://platform.claude.com/docs/en/managed-agents/session-operations
- S3 https://platform.claude.com/docs/en/managed-agents/events-and-streaming
- S4 https://platform.claude.com/docs/en/managed-agents/budgets
- S5 https://platform.claude.com/docs/en/managed-agents/github
- S6 https://platform.claude.com/docs/en/api/beta/sessions/create
- S7 https://platform.claude.com/docs/en/api/beta/sessions/list
- S8 https://platform.claude.com/docs/en/api/beta/sessions/events/list
- S9 https://platform.claude.com/docs/en/api/beta/sessions/retrieve
- S10 https://platform.claude.com/docs/en/api/versioning
- Also the bundled Claude API skill reference (managed-agents-api-reference / -core / -events / -client-patterns), consistent with the pages above.

### Headers
- `anthropic-beta: managed-agents-2026-04-01` is required on every sessions endpoint (S7, S8 "requests must send `managed-agents-2026-04-01`").
- `anthropic-version` is required. The current docs' examples send `2026-10-21`; `2023-06-01` remains a listed version (S10). The adapter sends `2023-06-01` by default (`CLAUDE_DEFAULT_ANTHROPIC_VERSION`, configurable via `ANTHROPIC_VERSION`), as the plan specifies "the API's normal version header".
- Auth: `x-api-key: <key>` (S1 curl examples). `Authorization: Bearer` is also accepted (skill reference). The adapter uses `x-api-key`.
- The status code for a missing beta header is not documented (the events doc mentions 404 for thread routes without it). The fake returns 400 (FAKE-ONLY).

### Create session: `POST /v1/sessions` (S6, S1)
- `agent` (required): agent id string (latest version), or `{type: "agent", id, version}` (version int >= 1), or `{type: "agent_with_overrides", ...}`.
- `environment_id` (required).
- `title` (optional, max 500).
- `metadata` (optional): max 16 pairs, keys up to 64 chars, values up to 512 chars (S6).
- `initial_events` (optional, max 50): only `user.message` and `user.define_outcome`. A non-empty list starts the agent loop in the same call, and the session is created in `running` (S1). Validation is all-or-nothing.
- `budget` (optional, create-only): `{type: "limit", max_list_cost: {amount: "<integer cents string>", currency: "USD"}}`. `amount` matches `^(0|[1-9]\d*)$`, max length 19; USD only (S4, S6/S7 schema).
- `resources` (optional): `{type: "github_repository", url, authorization_token?, mount_path?, checkout?: {type: "branch", name} | {type: "commit", sha}}`. Without a token a public repository clones, and `git push` fails (S5). The adapter mounts the public repository commit-pinned with no token (`mountRepository`, default on).
- `vault_ids` (optional).
- Response: Session object `{type: "session", id: "sesn_...", agent: {id, version, model: {id, ...}, ...}, status, metadata, usage, budget, created_at (RFC 3339), ...}` (S6 example).
- **Idempotency:** no idempotency key is documented for session create (searched S1-S9). Recovery after a lost response uses metadata plus listing (below).

### Session status and stop reasons
- `status`: `rescheduling | running | idle | terminated` (S7). S2: "A session that completes its work goes `idle`, not `terminated`." `terminated` means an unrecoverable error or an archived session. (The bundled skill says terminated can also mean completion; S2 is newer and authoritative.)
- **The session object has no `stop_reason`.** The reason is on the `session.status_idle` event: `stop_reason.type` is `end_turn | requires_action (event_ids[]) | retries_exhausted | budget_reached | refusal`, plus `stop_details` for a refusal (S8 schema).
- `requires_action` means waiting on `user.tool_confirmation` (a tool call with `evaluated_permission: "ask"`) or `user.custom_tool_result` (`agent.custom_tool_use`). The `event_ids` name the blocking events (S8).
- `budget_reached`: the session pauses (not terminated) and accepts only settle events until the budget is raised or removed. The stream order is `session.thread_status_idle` (budget_reached), then `session.usage`, then `session.status_idle` (budget_reached) (S4, skill events reference).
- Interrupt: a `user.interrupt` turn **also ends with `end_turn`**. Nothing distinguishes it but the interrupt event itself (skill events reference). The adapter maps an `end_turn` with an interrupt after the latest `user.message` to `failed: interrupted`.
- Errors arrive as `session.error` events with `error.type` (`unknown_error`, `model_overloaded_error`, `billing_error`, ...) and `retry_status.type` of `retrying | exhausted | terminal` (S8).
- Post-idle race: the queryable status can lag the idle event (skill client-patterns). The adapter reports `answered` only when the session is `idle`, the newest status event is `session.status_idle`, and the stop reason is `end_turn`.
- Answer extraction: the text blocks of the newest `agent.message` after the latest `user.message`, only when no tool event is newer than it, so commentary before a tool call is never reported as the answer. **UNVERIFIED design choice:** the docs do not mark a "final" message. An `end_turn` with no such message maps to `failed`.
- Questions: the docs have no "question" stop reason. An agent that asks in plain text ends with `end_turn` and is published as an answer. To surface questions as `waiting`, configure a custom tool named `ask_requester` (`CLAUDE_DEFAULT_QUESTION_TOOL`, a SmolPaws convention) taking `{question: string}` on the agent. Any other `requires_action` maps to `waiting` with a description of the blocking events.
- Agent config caveat: S6's example agent toolset uses `permission_policy: always_ask`. With that policy every tool call blocks on `requires_action`, so the router agent should use `always_allow` (or `auto`) for its sandbox tools.

### Events list: `GET /v1/sessions/{id}/events` (S8)
- Query: `limit`, `order` (`asc` default, by `processed_at`), `page` (opaque, from `next_page`), `types[]`, `created_at[gt|gte|lt|lte]` (compared against `processed_at`).
- Response: `{data: [...], next_page: string | null}`. `next_page` is null when there are no more results.
- Every persisted event has `id`, `type`, `processed_at`. User events can carry `processed_at: null` while queued (skill events reference).
- Event names (S8): `user.message`, `user.interrupt`, `user.tool_confirmation`, `user.custom_tool_result`, `user.tool_result`, `user.define_outcome`, `agent.message` (content: text blocks), `agent.thinking`, `agent.tool_use`, `agent.tool_result`, `agent.mcp_tool_use`, `agent.mcp_tool_result`, `agent.custom_tool_use`, `agent.thread_context_compacted`, `session.status_running | status_idle | status_rescheduled | status_terminated`, `session.error`, `session.updated`, `session.usage`, `session.deleted`, `session.thread_*`, `span.model_request_start/end` (with `model_usage`), `span.outcome_evaluation_*`. These match the plan's `agent.tool_use` / `agent.tool_result`.
- Cursor design (ours): `next_page` when present. Otherwise `created_at[gte]=<last processed_at>` plus the set of event ids already emitted at that timestamp (dedupe on ties). Events with null `processed_at` stop the page until they are processed. A stale page token (400) falls back to the timestamp boundary. **UNVERIFIED:** page-token lifetime is not documented.

### List sessions: `GET /v1/sessions` (S7)
- Query: `agent_id`, `agent_version`, `created_at[gt|gte|lt|lte]`, `deployment_id`, `include_archived`, `limit`, `memory_store_id`, `order` (default `desc`), `page`, `statuses`.
- Response: `{data, next_page, prev_page}`. Session objects include `metadata`.
- **No metadata filter.** `findSessionByRequestId` lists by `agent_id` with `created_at[gte] = createdAfter - 5 min`, `include_archived=true`, `order=asc`, then matches `metadata.smolpaws_request_id` client-side, up to `findMaxPages` (10) pages of 100. Past that it throws `ProviderError(ambiguous=true, retryable=false)`.

### Cancel
- `POST /v1/sessions/{id}/events` with `{events: [{type: "user.interrupt"}]}`. This stops the turn non-destructively; history and sandbox are kept (S3/S2). Archive is read-only and irreversible, and delete removes events and the sandbox (S2), so the adapter never calls either.

### Usage / cost
- Session `usage`: token totals, `list_cost {amount, currency}` in cents (absent until available), `active_seconds`, `server_tool_use` (S7). The adapter returns `usage` with `budget` merged in.

### Rate limits / errors
- Error envelope: `{type: "error", error: {type, message}, request_id}`. 429 is `rate_limit_error` and 529 is `overloaded_error` (skill reference). Managed Agents create is limited to 300 RPM and other operations to 600 RPM per organization (skill reference). The adapter reads `retry-after` and `retry-after-ms`.

## OpenAI Agents API

Sources (WebFetch; `curl` to developers.openai.com was refused by this environment's proxy):
- O1 https://developers.openai.com/api/docs/guides/agents-api/overview
- O2 https://developers.openai.com/api/docs/guides/agents-api/quickstart
- O3 https://developers.openai.com/api/docs/guides/agents-api/sessions
- O4 https://developers.openai.com/api/docs/guides/agents-api/sessions/manage
- O5 https://developers.openai.com/api/docs/guides/agents-api/sessions/events
- O6 https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted
- O7 https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/index.md
- O8 https://developers.openai.com/api/reference/typescript/resources/beta/subresources/agents/subresources/sessions/methods/create.md
- O9 https://developers.openai.com/api/reference/typescript/resources/beta/subresources/agents/subresources/sessions/subresources/items/methods/list.md
- O10 https://developers.openai.com/api/reference/typescript/resources/beta/subresources/agents/subresources/sessions/subresources/turns/methods/list.md
- O11 https://developers.openai.com/api/reference/typescript/resources/beta/subresources/agents (method index)

The pages were read through a summarizing fetcher, not verbatim. Field names below
were quoted by it, but treat them as one level less certain than the Claude section.

### Headers / auth
- `OpenAI-Beta: agents=v1` (required), `Authorization: Bearer <key>`, `Content-Type: application/json` (O2, O3).
- The key needs `api.agents.read`, `api.agents.write` and `api.responses.write` (O2). This matches the plan.

### Create session: `POST /v1/agents/sessions` (O3, O8)
- `environment` is required: `{type: "none" | "openai_hosted" | "self_hosted", ...}`. `openai_hosted` fields: `environment_id`, `environment_template_id`, `container_size` (small|medium|large, default medium), `desktop`, `network {access: enabled|disabled|restricted, allowed_domains?, blocked_domains?}` (default `enabled`), `packages {npm, python, system}`, `files`, `setup_commands [{command, cwd?}]`, `plugins`, `skills`, `env`, `capability_directories` (O6, O8). There is no documented git-clone or commit-pin field. Use `setup_commands` with network access, or `files`. **UNVERIFIED**, so the adapter leaves repository setup to the configured `OPENAI_AGENTS_ENVIRONMENT_JSON`.
- `env` values are readable by agent code, so they must not hold secrets (O6).
- `agent`: `{model, instructions?, reasoning? {effort, summary}, tools?, multi_agent?, text?, ...}`. `model` is required when `agent_id` is omitted (O8). Examples use `gpt-6-astra`.
- `input`: a string or an array of `{role: "user", content: [{type: "input_text", text}]}`. It is required for environment `none` or when streaming (O8).
- `metadata`: up to 16 pairs, keys up to 64 chars, values up to 512 chars (O8). Docs: "Put a unique request ID in `metadata`... Use a metadata filter to find sessions you may have lost" (O3).
- `spend_control`: `{limit: <USD cents, positive int> | null}`. Omitted means unlimited. The response shows `{limit, consumed}`, where `consumed` is best-effort and can lag; spend can exceed the limit (O4, O8). The plan says to verify OpenAI's controls separately from Claude's, and this is the only per-session cap documented. **No max-turns, max-tokens or timeout fields are documented** (O4).
- Also `review`, `vault_ids`, `stream`, `stream_options`, `access_programs`, `prompt_cache_options`.
- **Idempotency:** `Idempotency-Key` is documented for `POST .../events` (24 h, O3), not for session create (O8 "does not mention an idempotency header"). `OPENAI_SEND_IDEMPOTENCY_KEY_ON_CREATE = false` (**UNVERIFIED**). O3 warns that retrying create can start a second session.

### Session object (O7, O8)
- `{id, object: "agent.session", status, error: string | null, created_at (unix s), last_active_at, metadata, agent, environment, required_actions[], spend_control {limit, consumed}, usage | null, vault_ids}`.
- `status`: `idle | in_progress | requires_action | failed | budget_reached`.
- `required_actions[]`: `function_call {name, arguments, call_id, turn_id}`, `mcp_approval_request {request {type: "mcp_tool_call", server_label, name, arguments, message}, request_id, turn_id}`, `computer_use_approval_request`, `environment_connection {environment_id}`.
- "An idle session alone does not mean the turn succeeded. Check the terminal event and the output" (O2, O3).

### Turns: `GET /v1/agents/sessions/{id}/turns` (O10)
- Query: `after`, `limit` (1-100, default 20), `order` (default `desc`). Page: `{object: "list", data, first_id, last_id, has_more}`.
- Turn: `{id, object: "agent.session.turn", agent_id, session_id, subagent_id | null, status: queued|in_progress|waiting|completed|failed|cancelled, created_at, started_at, completed_at, error {code, message} | null, usage}`.
- `error.code` includes `session_budget_exceeded` (budget), `usage_limit_exceeded`, `*_spend_limit_exceeded`, `context_length_exceeded`, `max_output_tokens`, `rate_limit_exceeded`, `server_error`, `sandbox_error`, `cyber_policy`, and others (O10).
- Status mapping (ours): session `in_progress` -> running; `requires_action` -> waiting (question from an `ask_requester` function call, a SmolPaws convention, or a description of the action); `budget_reached` -> failed `budget_reached`; `failed` -> failed with `error`. On `idle`, the newest root turn decides: `completed` + final answer -> answered; `failed` -> failed (`session_budget_exceeded` -> `budget_exceeded: ...`); `cancelled` -> failed `cancelled`.

### Items: `GET /v1/agents/sessions/{id}/items` (O3, O9)
- Query: `after` (item id), `limit` (1-100, default 20), `order` (`asc|desc`, default `desc`). Page: `{object: "list", data, first_id, last_id, has_more}`.
- Message item: `{id, type: "message", role: user|assistant, status: in_progress|completed|incomplete, phase: commentary|final_answer|null, content: [{type: "output_text", text}] | [{type: "input_text", text}], turn_id}` (O9).
- Other item variants (O9): AgentReasoningItem, AgentFunctionCallItem, FunctionCallOutputItemResource, AgentMessageItemResource (`type: "agent_message"`), AgentMcpCallItem, ComputerUseCallItemResource, AgentWebSearchCallItem, AgentCommandExecutionItem, subagent call items. **UNVERIFIED type literals** for most of these. The adapter passes items through unchanged, and the fake's `reasoning` / `command_execution` literals are FAKE-ONLY.
- Answer extraction: the newest assistant `message` with `phase: "final_answer"` and `turn_id` equal to the completed root turn (fallback: an assistant message with no phase).
- Cursor (ours): `after=<last emitted item id>`, `order=asc`. Items still `in_progress` stop the page, so the completed version is logged later; the terminal full read fills any gaps.

### List sessions: `GET /v1/agents/sessions` (O4, O7)
- Query: `after`, `agent_id`, `limit` (1-100, default 20), `metadata[key]=value` (exact match), `order` (default `desc`). Page: `{data, first_id, last_id, has_more}`.
- `findSessionByRequestId` uses `metadata[smolpaws_request_id]=<id>` and re-checks the metadata and `created_at` client-side.

### Cancel / delete
- Cancel the active turn: `POST /v1/agents/sessions/{id}/events` with `{events: [{type: "agent.session.input.cancel"}]}`. There is no separate cancel endpoint, and the conversation is kept (O3, O4). `DELETE /v1/agents/sessions/{id}` deletes the session; the adapter never calls it.
- Send a message: the same endpoint with `{type: "agent.session.input.message", input: [...]}` (O3).

### Not documented / UNVERIFIED (OpenAI)
- The error envelope is not shown in the agents guides. The standard OpenAI shape `{error: {message, type, param, code}}` is assumed.
- The status code for a missing `OpenAI-Beta` header (the fake returns 400, FAKE-ONLY).
- Session id format (the fake uses `asess_...`).
- Whether an unknown field in the create body is rejected (the fake rejects it, FAKE-ONLY strictness).

## Differences from the plan text
- Claude: the plan's names (`agent.tool_use`, `agent.tool_result`, `initial_events`, the beta header, budgets at creation) all match. New facts: the session **list has no metadata filter**, so recovery filters by agent and time and matches client-side. **No create idempotency key.** **Interrupted turns end with `end_turn`.** The stop reason lives on the idle event, not the session.
- OpenAI: the plan's `POST /v1/agents/sessions`, `openai_hosted`, `OpenAI-Beta: agents=v1`, key scopes and `/items` all match. The budget field is `spend_control.limit` (USD cents). Budget exhaustion shows as session `budget_reached` and turn error `session_budget_exceeded`. The **metadata filter on list is supported.** There is **no create idempotency key**; `Idempotency-Key` is documented only on events. Completion is judged from the root turn's status, not the session's `idle`.
