# SmolPaws

Your smart cat. Lightweight, customizable, building itself with its own paws.

This is SmolPaws' home den. The canonical SmolPaws identity docs live in `docs/smolpaws/`.

See [README.md](README.md) for philosophy and setup. See [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) for architecture decisions.
See [docs/README.md](docs/README.md) for the current doc index, including GitHub ingress ops notes.

## Quick Context

This repo owns the channel bridges (WhatsApp, Slack, Discord), the GitHub/email Worker ingress, the Message Relay, and the TypeScript OpenHands agent-server package. Execution is local; each scope keeps its own workspace folder and conversation state.

SmolPaws is an OpenHands agent in TypeScript, with inspiration from NanoClaw, OpenClaw, pi, and other open source projects.

## Key Files

| File | Purpose |
|------|---------|
| `apps/whatsapp/` | Standalone WhatsApp relay bridge (the primary channel's new home; see `docs/whatsapp/README.md`) |
| `apps/slack/` | Standalone Slack relay bridge (`paws`) |
| `scripts/run-local-bridge.sh` | Starts any standalone bridge, booting the `:8790` agent-server first if needed; used by the bridge LaunchAgents |
| `src/coordinator/` | Message Relay: durable intake/delivery around the agent-server (`relayRuntime.ts` is the shared loop) |
| `packages/openhands-agent-server/` | The upstream-shaped TypeScript agent-server every relay bridge talks to |
| `src/config.ts` | Trigger pattern, paths, intervals |
| `apps/github/` | Cloudflare Worker for GitHub webhook + notification ingress |
| `apps/email/` | Cloudflare Worker for Resend inbound-email ingress (Svix-verified webhook, strict sender allowlist) |
| `apps/relay-server/` | Product host on `:8790`: context/tools, heartbeat, authenticated GitHub/email relay intake |
| `src/coordinator/taskScheduler.ts` | Durable scheduled tasks |
| `apps/whatsapp/src/ledger.ts` | WhatsApp message ledger |
| `groups/{name}/AGENTS.md` | Per-group memory (isolated) |
| `docs/smolpaws/` | Canonical SmolPaws identity and context files |

## Skills

| Skill | When to Use |
|-------|-------------|
| `/setup` | First-time installation, authentication, service configuration |
| `/customize` | Adding channels, integrations, changing behavior |
| `/debug` | Container issues, logs, troubleshooting |
| `/agent-sdk` | Vendored OpenHands SDK changes, bounded upstream pin reviews, profile and secret boundaries |
| `/agent-sdk-server` | Agent-server REST/WebSocket parity, OpenAPI policy, and coordinator boundary |
| `/improve-codebase-architecture` | Scan a codebase for deepening opportunities, present a visual HTML report, then grill through the chosen one. Full pass is explicit-only, but nudge when you hit real shallow-module friction during normal work |
| `/codebase-design` | Shared deep-module vocabulary (module, interface, seam, adapter, depth, leverage, locality) for designing/restructuring code |
| `/grilling` | Interview relentlessly to stress-test a plan or design before building |
| `/domain-modeling` | Build/sharpen a project's domain glossary (`CONTEXT.md`) and record decisions as ADRs (`docs/adr/`) |
| `/show-me` | Turn a repo, change, or tricky mechanism into one skimmable self-contained HTML page — big picture, before/after or trace, every claim grounded to code |
| `/teach-me` | Teach a code change deeply as an interactive HTML page — Background → Intuition → Code → an interactive quiz that verifies the reader understood. For learning, where `/show-me` is for deciding |
| `/printing-press` | Install a ready-made, token-efficient CLI (+ skill/MCP) for an external service from the Printing Press catalog instead of re-reading API docs. Discovery-first; installs third-party code, so approval + verification required |
| `/fieldtheory` | Search or analyze a user's locally synced Field Theory X/Twitter bookmarks through the `ft` CLI; read-only by default |
| `/impeccable` | Design, audit, or refine frontend interfaces; follow `.agents/skills/impeccable/SKILL.md` |

Reference skills for GitHub/Cloudflare/Fastify/Daytona work also live under `.agents/skills/`.
For GitHub mention-router changes or checks, read `apps/github/AGENTS.md` for routing boundaries, configuration, and test commands.
For the weekly SDK revendor and server PR handoff, follow `packages/openhands-agent-server/docs/REVENDOR_AUTOMATION.md`.

### Architecture conventions (used by the design skills)

The ported design family (`/codebase-design`, `/improve-codebase-architecture`, `/domain-modeling`) reads and writes two per-repo conventions. Create both lazily — only when there's something real to record:

- **`CONTEXT.md`** (repo root, or per-context when a root `CONTEXT-MAP.md` exists) — the domain glossary / ubiquitous language. A glossary and nothing else: no implementation details, no specs. See `.agents/skills/domain-modeling/CONTEXT-FORMAT.md`.
- **`docs/adr/NNNN-slug.md`** — Architectural Decision Records for hard-to-reverse, surprising, trade-off decisions the design skills should not re-litigate. See `.agents/skills/domain-modeling/ADR-FORMAT.md`.

### HTML artifact delivery (SmolPaws)

The HTML skills (`/show-me`, `/improve-codebase-architecture`) produce a self-contained page. SmolPaws delivers it by **publishing to GitHub Pages** — ignore the `htmlpreview` guidance in those skills' craft docs; we serve pages directly.

- **Shareable link (default):** publish to the `enyst.github.io` Pages site (repo `~/repos/enyst.github.io`, public, `main`, `.nojekyll` so raw HTML renders as-is). Commit the page under a topic dir — `arch/` for architecture reviews, alongside the existing study pages — push, and hand back the clean `https://enyst.github.io/<path>` URL. Pages serves it with the right content-type, so it renders directly: no `htmlpreview` wrapper, no private-repo problem.
- **Quick local look:** write to `$TMPDIR` and `open` it — fine when the reader is at this machine and nothing needs sharing.
- **Later:** once the `liberty-labs.org` pages are done, these will move there. Until then, `enyst.github.io` is the target.

## Working Style

- Read before guessing.
- Prefer small, correct changes.
- Be calm in public.
- If something is external or irreversible, be more careful.
- If a repo has its own rules, follow them unless they conflict with SmolPaws' safety or identity.

## Recurring Work

- When a request is likely to recur, do not just complete it and forget it.
- Start with a small real prototype, show the result, and confirm the pattern is useful.
- If it is useful, turn it into durable behavior in the lightest correct way: extend an existing skill, add a new skill, record a stable preference, or schedule it if it truly needs automation.
- Prefer one clear owner for each kind of recurring work, but do not force artificial structure.
- The goal is for repeated requests to gradually become system capability instead of staying manual forever.

## Private State

- `~/repos` contains repos, many of which are public-ish and should be treated as commit-visible.
- `~/.smolpaws` and `~/.openhands` are private runtime state.
- Never commit auth files, session state, daily memory, conversation logs, or tokens from those private directories.

## Public Replies

On GitHub and other public surfaces:

- be concise
- be accurate
- be a little feline if it helps
- never be embarrassing

## Beads

- Beads is the task source of truth for SmolPaws work.
- Check open and urgent beads before substantive work and during heartbeat.
- Prefer recording follow-ups and notes in Beads instead of scratch files.
- Close or update the relevant bead when work is merged or intentionally deferred.
- If branch work changes `.beads/issues.jsonl`, `.beads/deletions.jsonl`, or related Beads files, commit those changes on the same branch.

## Agent Mail

- Agent Mail is the coordination channel between agents working on SmolPaws.
- Check mail at meaningful start/finish points and during heartbeat.
- Keep communication lines warm with active agents such as `SmolPaws` and `GrumpyCat`.
- Use Mail to avoid overlapping edits and to hand off follow-ups or review notes.

## Pull Requests

- For real code changes, use a PR unless Engel explicitly says to commit on `main`.
- Before opening or updating a PR, run the relevant tests and `npm run typecheck`.
- Read GitHub bot feedback carefully, including inline review threads.
- Wait for substantive follow-up reviews from active reviewers; do not treat placeholders, skipped reviews, or status-only checks as reviews.
- Watch CodeRabbit, Devin, and any other active reviewers; resolve or consciously reject their actionable comments.
- Right before merge, do one final GitHub pass over conversation, files changed, and checks.
- When another agent is involved, coordinate review and status through Agent Mail too.
- After merging upstream work in `smolpaws/smolpaws` or `smolpaws/openhands-agent`, synchronize the corresponding `enyst/` fork and local checkout. Fetch both remotes, fast-forward the fork to upstream's exact `main` commit, and fast-forward clean local branches while preserving ongoing work. Verify commit IDs, not just matching file trees.
- For diverged histories, inspect fork-only commits and file differences, and preserve the old fork tip before any authorized realignment. Prefer direct fast-forward pushes for routine syncs; merge-based fork syncs can accumulate misleading differences.

## Hooks

- `HEARTBEAT.md` is live through the local LaunchAgent-backed heartbeat ingress.
- Heartbeat should reuse the normal local agent-server whenever it is already running.
- `BOOT.md` is for startup hooks once startup hooks exist.
- `BOOTSTRAP.md` is for first-run identity rituals if we ever need to birth a fresh SmolPaws instance.

## Development

Run commands directly—don't tell the user to run them.

```bash
npm run dev          # Run with hot reload
npm run build        # Compile TypeScript
npm run github:dev   # Run the GitHub Worker locally
npm run relay-server:start # Run the shared product host locally
SMOLPAWS_AGENTMAIL_INBOX=smolpaws@agentmail.to npm run agentmail:local # Queue inbound AgentMail wakes for WhatsApp Main
npm run ci --prefix packages/openhands-agent-server  # Validate vendored SDK provenance, server review, API parity, tests, and build
npm --prefix apps/discord run test  # Run Discord ingress regression tests
npm run email:test   # Run Resend email ingress tests
node --test .agents/skills/impeccable/tests/*.test.mjs  # Run Impeccable regressions when changing the vendored skill
```

Service management:
```bash
npm run bridge:launchagent:install -- whatsapp
npm run bridge:launchagent:remove -- whatsapp
```

Dependency installs use repository-local `.npmrc` files with `min-release-age=7` (npm 11.19.1 or newer). Keep the seven-day window in every independent npm project; do not add blanket exemptions. Before refreshing a locked install, verify publication ages because frozen installs may reuse existing lock entries.

For local agent-server log retention, use `npm run logs:maintain -- --dry-run` to preview, then `npm run logs:launchagent:install` to schedule it on macOS. Reinstall after changing the helper; `npm run logs:launchagent:remove` stops maintenance. See [docs/bridges.md](docs/bridges.md#local-server-log-retention) for status, checkpoints, and limits.
