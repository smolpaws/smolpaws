// Builds the configured provider adapters from Worker env. A provider is
// returned only when every value it needs is present; nothing is logged.

import type { Provider, ProviderAdapter } from "../types.js";
import { createClaudeManagedAdapter } from "./claudeManaged.js";
import { createOpenAIAgentsAdapter } from "./openaiAgents.js";

export { createClaudeManagedAdapter } from "./claudeManaged.js";
export { createOpenAIAgentsAdapter } from "./openaiAgents.js";
export { ProviderHttpError } from "./http.js";

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function nonEmpty(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v ? v : undefined;
}

/**
 * Env keys:
 * - Claude: ANTHROPIC_API_KEY, CLAUDE_AGENT_ID, CLAUDE_ENVIRONMENT_ID (required);
 *   CLAUDE_AGENT_VERSION, CLAUDE_MODEL, CLAUDE_BUDGET_CENTS, CLAUDE_API_BASE_URL,
 *   ANTHROPIC_VERSION, CLAUDE_MOUNT_REPOSITORY ("false" to disable).
 * - Codex: OPENAI_API_KEY, OPENAI_AGENTS_MODEL (required); OPENAI_AGENTS_INSTRUCTIONS,
 *   OPENAI_AGENTS_SPEND_LIMIT_CENTS, OPENAI_AGENTS_ENVIRONMENT_JSON, OPENAI_AGENTS_REASONING_EFFORT,
 *   OPENAI_API_BASE_URL.
 */
export function createProviders(
  env: Record<string, string | undefined>,
  fetcher?: typeof fetch,
): Partial<Record<Provider, ProviderAdapter>> {
  const out: Partial<Record<Provider, ProviderAdapter>> = {};

  const anthropicKey = nonEmpty(env.ANTHROPIC_API_KEY);
  const agentId = nonEmpty(env.CLAUDE_AGENT_ID);
  const environmentId = nonEmpty(env.CLAUDE_ENVIRONMENT_ID);
  const agentVersionRaw = nonEmpty(env.CLAUDE_AGENT_VERSION);
  const agentVersion = positiveInt(agentVersionRaw);
  // An invalid pinned version disables the provider rather than silently using latest.
  if (anthropicKey && agentId && environmentId && (agentVersionRaw === undefined || agentVersion !== undefined)) {
    const budgetCents = positiveInt(env.CLAUDE_BUDGET_CENTS);
    out.claude = createClaudeManagedAdapter(
      {
        apiKey: anthropicKey,
        agentId,
        agentVersion,
        environmentId,
        model: nonEmpty(env.CLAUDE_MODEL),
        budget: budgetCents ? { maxListCostCents: budgetCents } : undefined,
        baseUrl: nonEmpty(env.CLAUDE_API_BASE_URL),
        anthropicVersion: nonEmpty(env.ANTHROPIC_VERSION),
        mountRepository: env.CLAUDE_MOUNT_REPOSITORY?.trim().toLowerCase() !== "false",
      },
      fetcher,
    );
  }

  const openaiKey = nonEmpty(env.OPENAI_API_KEY);
  const model = nonEmpty(env.OPENAI_AGENTS_MODEL);
  if (openaiKey && model) {
    let environment: Record<string, unknown> | undefined;
    const envJson = nonEmpty(env.OPENAI_AGENTS_ENVIRONMENT_JSON);
    let envOk = true;
    if (envJson) {
      try {
        const parsed = JSON.parse(envJson) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) environment = parsed as Record<string, unknown>;
        else envOk = false;
      } catch {
        envOk = false;
      }
    }
    if (envOk) {
      const spend = positiveInt(env.OPENAI_AGENTS_SPEND_LIMIT_CENTS);
      out.codex = createOpenAIAgentsAdapter(
        {
          apiKey: openaiKey,
          model,
          environment,
          instructions: nonEmpty(env.OPENAI_AGENTS_INSTRUCTIONS),
          limits: spend ? { spendLimitCents: spend } : undefined,
          reasoningEffort: nonEmpty(env.OPENAI_AGENTS_REASONING_EFFORT),
          baseUrl: nonEmpty(env.OPENAI_API_BASE_URL),
        },
        fetcher,
      );
    }
  }
  return out;
}
