terraform {
  # The Anthropic provider requires Terraform 1.11 or later.
  required_version = ">= 1.11.0"

  required_providers {
    anthropic = {
      source = "anthropics/anthropic"
      # Public beta: resource types and arguments can change between releases.
      # Pin exactly and commit .terraform.lock.hcl so upgrades are deliberate.
      version = "= 0.1.0"
    }
  }
}

# Credentials come from the environment, never from this configuration:
# export ANTHROPIC_API_KEY=<workspace-scoped Developer API key>
# (an Admin API key or an organization-scoped key cannot manage Managed Agents resources).
provider "anthropic" {
  # Every plan verifies the credential belongs to this organization.
  organization_id = var.organization_id
  # Optional check that the key acts in the expected workspace.
  workspace_id = var.workspace_id
}
