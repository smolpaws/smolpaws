import { z } from 'zod';
export { conversationRuntimeSchema, conversationContainerOptionsSchema, conversationWorktreeOptionsSchema, type ConversationRuntime, type ConversationContainerOptions, type ConversationWorktreeOptions, } from './runtime.js';
export * from './condenser-settings.js';
export declare const RAW_LLM_FIELDS_IGNORED_WHEN_PROFILE_SELECTED: readonly ["provider", "model", "openaiApiMode", "baseUrl", "apiVersion", "timeout", "temperature", "topP", "topK", "maxInputTokens", "maxOutputTokens", "reasoningEffort", "reasoningSummary", "promptCacheRetention", "promptCacheKey", "inputCostPerToken", "outputCostPerToken"];
export type RawLlmFieldIgnoredWhenProfileSelected = (typeof RAW_LLM_FIELDS_IGNORED_WHEN_PROFILE_SELECTED)[number];
export type ProfileSelectedLlmSettings = {
    readonly profileId?: string | null;
    readonly encrypted_reasoning?: string | null;
} & {
    readonly [K in RawLlmFieldIgnoredWhenProfileSelected]?: unknown;
};
export declare const AGENT_SETTINGS_SCHEMA_VERSION = 9;
export declare const CONVERSATION_SETTINGS_SCHEMA_VERSION = 1;
export declare const observabilityMetadataSchema: z.ZodRecord<z.ZodString, z.ZodUnknown>;
export declare const observabilityTagsSchema: z.ZodArray<z.ZodString>;
export declare const observabilitySpanNameSchema: z.ZodString;
export declare const conversationSettingsSchema: z.ZodObject<{
    max_iterations: z.ZodDefault<z.ZodNumber>;
    observability_metadata: z.ZodDefault<z.ZodNullable<z.ZodRecord<z.ZodString, z.ZodUnknown>>>;
    observability_tags: z.ZodDefault<z.ZodNullable<z.ZodArray<z.ZodString>>>;
    observability_span_name: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    default_runtime: z.ZodDefault<z.ZodEnum<{
        local: "local";
        docker: "docker";
        worktree: "worktree";
    }>>;
    worktree_base: z.ZodDefault<z.ZodEnum<{
        ref: "ref";
        default_branch: "default_branch";
        head: "head";
    }>>;
    worktree_base_ref: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    worktree_branch_prefix: z.ZodDefault<z.ZodString>;
    container_memory: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    container_cpus: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
    container_browser: z.ZodDefault<z.ZodBoolean>;
    schema_version: z.ZodDefault<z.ZodLiteral<number>>;
}, z.core.$strict>;
export declare const openHandsAgentSettingsSchema: z.ZodPreprocess<z.ZodObject<{
    agent_kind: z.ZodDefault<z.ZodLiteral<"openhands">>;
    llm_profile_ref: z.ZodString;
    agent: z.ZodDefault<z.ZodString>;
    tools: z.ZodDefault<z.ZodNullable<z.ZodPreprocess<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        params: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    }, z.core.$strict>>>>>;
    persona: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    enable_classify_and_switch_llm_tool: z.ZodDefault<z.ZodBoolean>;
    active_meta_profile: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    meta_profile: z.ZodDefault<z.ZodNullable<z.ZodObject<{
        classifier_model: z.ZodString;
        classes: z.ZodDefault<z.ZodArray<z.ZodObject<{
            description: z.ZodString;
            model: z.ZodString;
        }, z.core.$strict>>>;
        prompt_template: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        model_table: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    }, z.core.$strict>>>;
    meta_profile_llms: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodObject<{
        profileId: z.ZodString;
        providerId: z.ZodString;
        model: z.ZodString;
        authType: z.ZodDefault<z.ZodEnum<{
            api_key: "api_key";
            subscription: "subscription";
        }>>;
        subscriptionVendor: z.ZodDefault<z.ZodNullable<z.ZodLiteral<"openai">>>;
        baseUrl: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        openAiApiMode: z.ZodOptional<z.ZodUnion<readonly [z.ZodLiteral<"chat_completions">, z.ZodLiteral<"responses">]>>;
        temperature: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        topP: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        topK: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        maxInputTokens: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        maxOutputTokens: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        timeoutSeconds: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        streamIdleTimeoutSeconds: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
        reasoningEffort: z.ZodDefault<z.ZodNullable<z.ZodUnion<readonly [z.ZodLiteral<"low">, z.ZodLiteral<"medium">, z.ZodLiteral<"high">]>>>;
        reasoningSummary: z.ZodDefault<z.ZodNullable<z.ZodUnion<readonly [z.ZodLiteral<"auto">, z.ZodLiteral<"concise">, z.ZodLiteral<"detailed">]>>>;
        verbosity: z.ZodOptional<z.ZodEnum<{
            low: "low";
            medium: "medium";
            high: "high";
        }>>;
        cachingPrompt: z.ZodDefault<z.ZodBoolean>;
        anthropicCacheTtl: z.ZodOptional<z.ZodEnum<{
            "5m": "5m";
            "1h": "1h";
        }>>;
        promptCacheRetention: z.ZodDefault<z.ZodNullable<z.ZodUnion<readonly [z.ZodLiteral<"24h">, z.ZodLiteral<"disabled">]>>>;
        promptCacheKey: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        supportsPromptCacheKey: z.ZodOptional<z.ZodBoolean>;
        headers: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodString>>;
        useProfileKeyOverride: z.ZodDefault<z.ZodBoolean>;
    }, z.core.$strict>>>;
    tool_concurrency_limit: z.ZodDefault<z.ZodNumber>;
    condenser: z.ZodPrefault<z.ZodPreprocess<z.ZodUnion<readonly [z.ZodObject<{
        condenser_kind: z.ZodDefault<z.ZodLiteral<"llm_summarizing">>;
        enabled: z.ZodDefault<z.ZodBoolean>;
        llm_profile_ref: z.ZodOptional<z.ZodString>;
        max_size: z.ZodDefault<z.ZodNumber>;
        max_tokens: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
        keep_first: z.ZodDefault<z.ZodNumber>;
        minimum_progress: z.ZodDefault<z.ZodNumber>;
        hard_context_reset_max_retries: z.ZodDefault<z.ZodNumber>;
        hard_context_reset_context_scaling: z.ZodDefault<z.ZodNumber>;
    }, z.core.$strict>, z.ZodObject<{
        condenser_kind: z.ZodLiteral<"no_op">;
        enabled: z.ZodDefault<z.ZodBoolean>;
    }, z.core.$strict>, z.ZodObject<{
        condenser_kind: z.ZodLiteral<"agent_reset">;
        enabled: z.ZodDefault<z.ZodBoolean>;
        warning_thresholds: z.ZodDefault<z.ZodArray<z.ZodNumber>>;
    }, z.core.$strict>]>>>;
    hard_condenser: z.ZodOptional<z.ZodNullable<z.ZodObject<{
        condenser_kind: z.ZodLiteral<"llm_summarizing">;
        llm_profile_ref: z.ZodString;
        hard_context_reset_max_retries: z.ZodDefault<z.ZodNumber>;
        hard_context_reset_context_scaling: z.ZodDefault<z.ZodNumber>;
    }, z.core.$strict>>>;
    verification: z.ZodDefault<z.ZodObject<{
        critic_enabled: z.ZodDefault<z.ZodBoolean>;
        critic_mode: z.ZodDefault<z.ZodUnion<readonly [z.ZodLiteral<"finish_and_message">, z.ZodLiteral<"all_actions">]>>;
        enable_iterative_refinement: z.ZodDefault<z.ZodBoolean>;
        critic_threshold: z.ZodDefault<z.ZodNumber>;
        max_refinement_iterations: z.ZodDefault<z.ZodNumber>;
        critic_server_url: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        critic_model_name: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    }, z.core.$strip>>;
    schema_version: z.ZodDefault<z.ZodLiteral<number>>;
    mcp_config: z.ZodDefault<z.ZodNullable<z.ZodUnknown>>;
}, z.core.$strict>>;
export declare const acpAgentSettingsSchema: z.ZodPreprocess<z.ZodObject<{
    agent_kind: z.ZodDefault<z.ZodLiteral<"acp">>;
    acp_server: z.ZodDefault<z.ZodUnion<readonly [z.ZodLiteral<"claude-code">, z.ZodLiteral<"codex">, z.ZodLiteral<"gemini-cli">, z.ZodLiteral<"custom">]>>;
    acp_command: z.ZodDefault<z.ZodArray<z.ZodString>>;
    acp_args: z.ZodDefault<z.ZodArray<z.ZodString>>;
    acp_model: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    acp_session_mode: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    acp_prompt_timeout: z.ZodDefault<z.ZodNumber>;
    acp_startup_timeout: z.ZodDefault<z.ZodNumber>;
    schema_version: z.ZodDefault<z.ZodLiteral<number>>;
    mcp_config: z.ZodDefault<z.ZodNullable<z.ZodUnknown>>;
}, z.core.$strict>>;
export declare const agentSettingsSchema: z.ZodUnion<readonly [z.ZodPreprocess<z.ZodObject<{
    agent_kind: z.ZodDefault<z.ZodLiteral<"openhands">>;
    llm_profile_ref: z.ZodString;
    agent: z.ZodDefault<z.ZodString>;
    tools: z.ZodDefault<z.ZodNullable<z.ZodPreprocess<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        params: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    }, z.core.$strict>>>>>;
    persona: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    enable_classify_and_switch_llm_tool: z.ZodDefault<z.ZodBoolean>;
    active_meta_profile: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    meta_profile: z.ZodDefault<z.ZodNullable<z.ZodObject<{
        classifier_model: z.ZodString;
        classes: z.ZodDefault<z.ZodArray<z.ZodObject<{
            description: z.ZodString;
            model: z.ZodString;
        }, z.core.$strict>>>;
        prompt_template: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        model_table: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    }, z.core.$strict>>>;
    meta_profile_llms: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodObject<{
        profileId: z.ZodString;
        providerId: z.ZodString;
        model: z.ZodString;
        authType: z.ZodDefault<z.ZodEnum<{
            api_key: "api_key";
            subscription: "subscription";
        }>>;
        subscriptionVendor: z.ZodDefault<z.ZodNullable<z.ZodLiteral<"openai">>>;
        baseUrl: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        openAiApiMode: z.ZodOptional<z.ZodUnion<readonly [z.ZodLiteral<"chat_completions">, z.ZodLiteral<"responses">]>>;
        temperature: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        topP: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        topK: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        maxInputTokens: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        maxOutputTokens: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        timeoutSeconds: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
        streamIdleTimeoutSeconds: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
        reasoningEffort: z.ZodDefault<z.ZodNullable<z.ZodUnion<readonly [z.ZodLiteral<"low">, z.ZodLiteral<"medium">, z.ZodLiteral<"high">]>>>;
        reasoningSummary: z.ZodDefault<z.ZodNullable<z.ZodUnion<readonly [z.ZodLiteral<"auto">, z.ZodLiteral<"concise">, z.ZodLiteral<"detailed">]>>>;
        verbosity: z.ZodOptional<z.ZodEnum<{
            low: "low";
            medium: "medium";
            high: "high";
        }>>;
        cachingPrompt: z.ZodDefault<z.ZodBoolean>;
        anthropicCacheTtl: z.ZodOptional<z.ZodEnum<{
            "5m": "5m";
            "1h": "1h";
        }>>;
        promptCacheRetention: z.ZodDefault<z.ZodNullable<z.ZodUnion<readonly [z.ZodLiteral<"24h">, z.ZodLiteral<"disabled">]>>>;
        promptCacheKey: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        supportsPromptCacheKey: z.ZodOptional<z.ZodBoolean>;
        headers: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodString>>;
        useProfileKeyOverride: z.ZodDefault<z.ZodBoolean>;
    }, z.core.$strict>>>;
    tool_concurrency_limit: z.ZodDefault<z.ZodNumber>;
    condenser: z.ZodPrefault<z.ZodPreprocess<z.ZodUnion<readonly [z.ZodObject<{
        condenser_kind: z.ZodDefault<z.ZodLiteral<"llm_summarizing">>;
        enabled: z.ZodDefault<z.ZodBoolean>;
        llm_profile_ref: z.ZodOptional<z.ZodString>;
        max_size: z.ZodDefault<z.ZodNumber>;
        max_tokens: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
        keep_first: z.ZodDefault<z.ZodNumber>;
        minimum_progress: z.ZodDefault<z.ZodNumber>;
        hard_context_reset_max_retries: z.ZodDefault<z.ZodNumber>;
        hard_context_reset_context_scaling: z.ZodDefault<z.ZodNumber>;
    }, z.core.$strict>, z.ZodObject<{
        condenser_kind: z.ZodLiteral<"no_op">;
        enabled: z.ZodDefault<z.ZodBoolean>;
    }, z.core.$strict>, z.ZodObject<{
        condenser_kind: z.ZodLiteral<"agent_reset">;
        enabled: z.ZodDefault<z.ZodBoolean>;
        warning_thresholds: z.ZodDefault<z.ZodArray<z.ZodNumber>>;
    }, z.core.$strict>]>>>;
    hard_condenser: z.ZodOptional<z.ZodNullable<z.ZodObject<{
        condenser_kind: z.ZodLiteral<"llm_summarizing">;
        llm_profile_ref: z.ZodString;
        hard_context_reset_max_retries: z.ZodDefault<z.ZodNumber>;
        hard_context_reset_context_scaling: z.ZodDefault<z.ZodNumber>;
    }, z.core.$strict>>>;
    verification: z.ZodDefault<z.ZodObject<{
        critic_enabled: z.ZodDefault<z.ZodBoolean>;
        critic_mode: z.ZodDefault<z.ZodUnion<readonly [z.ZodLiteral<"finish_and_message">, z.ZodLiteral<"all_actions">]>>;
        enable_iterative_refinement: z.ZodDefault<z.ZodBoolean>;
        critic_threshold: z.ZodDefault<z.ZodNumber>;
        max_refinement_iterations: z.ZodDefault<z.ZodNumber>;
        critic_server_url: z.ZodDefault<z.ZodNullable<z.ZodString>>;
        critic_model_name: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    }, z.core.$strip>>;
    schema_version: z.ZodDefault<z.ZodLiteral<number>>;
    mcp_config: z.ZodDefault<z.ZodNullable<z.ZodUnknown>>;
}, z.core.$strict>>, z.ZodPreprocess<z.ZodObject<{
    agent_kind: z.ZodDefault<z.ZodLiteral<"acp">>;
    acp_server: z.ZodDefault<z.ZodUnion<readonly [z.ZodLiteral<"claude-code">, z.ZodLiteral<"codex">, z.ZodLiteral<"gemini-cli">, z.ZodLiteral<"custom">]>>;
    acp_command: z.ZodDefault<z.ZodArray<z.ZodString>>;
    acp_args: z.ZodDefault<z.ZodArray<z.ZodString>>;
    acp_model: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    acp_session_mode: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    acp_prompt_timeout: z.ZodDefault<z.ZodNumber>;
    acp_startup_timeout: z.ZodDefault<z.ZodNumber>;
    schema_version: z.ZodDefault<z.ZodLiteral<number>>;
    mcp_config: z.ZodDefault<z.ZodNullable<z.ZodUnknown>>;
}, z.core.$strict>>]>;
export type ConversationSettings = z.infer<typeof conversationSettingsSchema>;
export type OpenHandsAgentSettings = z.infer<typeof openHandsAgentSettingsSchema>;
export type ACPAgentSettings = z.infer<typeof acpAgentSettingsSchema>;
export type AgentSettings = OpenHandsAgentSettings | ACPAgentSettings;
export declare function clearRawLlmFieldsWhenProfileSelected<T extends ProfileSelectedLlmSettings>(llm: T): T;
export declare function validateAgentSettings(data: unknown, options?: {
    readonly persisted?: boolean;
}): AgentSettings;
export declare function validateConversationSettings(data: unknown): ConversationSettings;
export declare function defaultAgentSettings(llmProfileRef: string): OpenHandsAgentSettings;
