# Claude Managed Agents config for the GitHub mention router

This directory manages the long-lived Claude side of the router: one
`anthropic_beta_agent` (model, system prompt, tools) and one
`anthropic_beta_environment` (cloud sandbox, networking, packages). The Worker
creates one session per request against them; sessions, budgets and run logs
are not managed here.

Provider: [`anthropics/anthropic`](https://registry.terraform.io/providers/anthropics/anthropic/latest/docs)
(public beta, pinned to `0.1.0` in `versions.tf`). Docs:
<https://platform.claude.com/docs/en/cli-sdks-libraries/sdks/terraform>.
Requires Terraform 1.11 or later.

## Credentials

Use a **workspace-scoped Developer API key** for the workspace the Worker's
`ANTHROPIC_API_KEY` lives in. Admin API keys and organization-scoped keys
cannot manage Managed Agents resources. `ant auth login` also works.

```sh
export ANTHROPIC_API_KEY=...                       # never commit it, never put it in tfvars
export TF_VAR_organization_id=00000000-0000-0000-0000-000000000000
export TF_VAR_workspace_id=wrkspc_...              # optional safety check
```

## Apply

```sh
cd apps/github/infra/terraform
terraform init
terraform plan
terraform apply
```

Commit `.terraform.lock.hcl` after the first `init` so provider upgrades are
deliberate. State is local by default and `.gitignore`d; it holds only resource
ids and config, but keep it somewhere durable (or add a backend) so a later
apply updates these resources instead of creating new ones.

Each apply that changes the agent publishes a new server-side agent version.
Environments are not versioned; changes apply to new sessions.

## Hand the ids to the Worker

The Worker reads three secrets. Pipe outputs straight into Wrangler so they never
land in shell history or files:

```sh
terraform output -raw agent_id       | npx wrangler secret put CLAUDE_AGENT_ID       --config ../../wrangler.toml
terraform output -raw agent_version  | npx wrangler secret put CLAUDE_AGENT_VERSION  --config ../../wrangler.toml
terraform output -raw environment_id | npx wrangler secret put CLAUDE_ENVIRONMENT_ID --config ../../wrangler.toml
```

Re-run the `CLAUDE_AGENT_VERSION` line after every apply that changes the agent.
A session that names the agent id plus a version stays on that version, so when
the Claude adapter passes both, a prompt change takes effect only when the
secret moves. Rolling back is putting the previous version number back.
Do not deploy or enable the router without authorization.

## Destroy

`deletion_protection` defaults to `true` on both resources. To remove them,
apply with `-var deletion_protection=false` first, then `terraform destroy`.
Destroy deletes the environment and archives the agent.

## What the sandbox can reach

`limited` networking with `allow_package_managers = true`, which covers the
Anthropic-maintained list of code hosts and registries (github.com,
api.github.com, codeload.github.com, githubusercontent release hosts, PyPI,
npm, ...). Add other hosts with `extra_allowed_hosts`. `uv` is preinstalled via
pip so the OpenHands software-agent-sdk test setup (`uv sync`, `uv run pytest`)
works; uv downloads managed Pythons from GitHub release hosts on that list. No
GitHub token or other credential enters the sandbox.
