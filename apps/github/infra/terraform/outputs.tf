# Feed these into the Worker secrets (see README.md):
#   CLAUDE_AGENT_ID, CLAUDE_AGENT_VERSION, CLAUDE_ENVIRONMENT_ID

output "agent_id" {
  description = "Managed Agents agent id (agent_...). Worker secret CLAUDE_AGENT_ID."
  value       = anthropic_beta_agent.reviewer.id
}

output "agent_version" {
  description = "Agent version this apply produced; sessions pinned to it do not drift. Worker secret CLAUDE_AGENT_VERSION."
  value       = anthropic_beta_agent.reviewer.version
}

output "environment_id" {
  description = "Cloud environment id (env_...). Worker secret CLAUDE_ENVIRONMENT_ID."
  value       = anthropic_beta_environment.sandbox.id
}
