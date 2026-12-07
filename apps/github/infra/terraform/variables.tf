variable "organization_id" {
  description = "Anthropic organization UUID (Console > Settings > Organization). The provider refuses credentials from any other organization."
  type        = string
}

variable "workspace_id" {
  description = "Optional workspace id (wrkspc_...). When set, the provider stops if the API key acts in a different workspace."
  type        = string
  default     = null
}

variable "name_prefix" {
  description = "Prefix for the agent and environment names."
  type        = string
  default     = "smolpaws-github-router"
}

variable "model" {
  description = "Claude model id for the review agent."
  type        = string
  default     = "claude-opus-5-5"
}

variable "model_effort" {
  description = "Model effort level: low, medium, high, xhigh or max."
  type        = string
  default     = "high"

  validation {
    condition     = contains(["low", "medium", "high", "xhigh", "max"], var.model_effort)
    error_message = "model_effort must be one of low, medium, high, xhigh, max."
  }
}

variable "requester_login" {
  description = "The only GitHub user whose requests the router forwards; named in the system prompt."
  type        = string
  default     = "enyst"
}

variable "extra_allowed_hosts" {
  description = "Hosts beyond the Anthropic-maintained package-manager list (which already includes github.com, api.github.com, codeload.github.com, pypi.org, files.pythonhosted.org, registry.npmjs.org). Bare hostnames or *.wildcards."
  type        = list(string)
  default     = []
}

variable "pip_packages" {
  description = "pip packages preinstalled in every session sandbox. uv drives the OpenHands software-agent-sdk test setup (uv sync, uv run pytest)."
  type        = list(string)
  default     = ["uv"]
}

variable "apt_packages" {
  description = "apt packages preinstalled in every session sandbox."
  type        = list(string)
  default     = []
}

variable "deletion_protection" {
  description = "Refuse to destroy or replace the agent/environment. Set false and apply before any destroy."
  type        = bool
  default     = true
}
