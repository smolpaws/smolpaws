import { z } from 'zod';
import { gitProviderRepositoryPageSchema } from '@smolpaws/openhands-agent';

import {
  conversationCreationFields,
  observabilityMetadataSchema,
  observabilityTagsSchema,
  observabilitySpanNameSchema,
  agentResponseResultSchema,
  askAgentRequestSchema,
  askAgentResponseSchema,
  bashEventPageSchema,
  bashEventSchema,
  executeBashRequestSchema,
  conversationInfoSchema,
  conversationPageSchema,
  forkConversationRequestSchema,
  gitChangeSchema,
  gitCommitsPageSchema,
  gitDiffSchema,
  healthStatusSchema,
  homeResponseSchema,
  serverInfoSchema,
  setConfirmationPolicyRequestSchema,
  setSecurityAnalyzerRequestSchema,
  startGoalRequestSchema,
  subdirectoryPageSchema,
  successSchema,
  sendMessageResponseSchema,
  updateConversationRequestSchema,
  updateSecretsRequestSchema,
  confirmationResponseRequestSchema,
  activateProfileResponseSchema,
  agentProfileDiagnosticsSchema,
  agentProfileListResponseSchema,
  agentProfilePayloadSchema,
  installedSkillResponseSchema,
  installedSkillsListResponseSchema,
  installSkillRequestSchema,
  llmProfilePayloadSchema,
  marketplaceCatalogResponseSchema,
  mcpServerPatchSchema,
  mcpServerSchema,
  metaProfileSchema,
  metaProfileNameSchema,
  metaProfileListResponseSchema,
  metaProfileDetailResponseSchema,
  metaProfileMutationResponseSchema,
  profileListResponseSchema,
  profileMutationResponseSchema,
  renameProfileRequestSchema,
  secretCreateRequestSchema,
  secretItemResponseSchema,
  secretsListResponseSchema,
  settingsResponseSchema,
  settingsSchemaResponseSchema,
  settingsUpdateRequestSchema,
  skillsRequestSchema,
  skillCatalogResponseSchema,
  skillsResponseSchema,
  syncResponseSchema,
  uninstallSkillResponseSchema,
  updateSkillResponseSchema,
  updateSkillStateRequestSchema,
  updateSkillStateResponseSchema,
  validateProfileRequestSchema,
  validateProfileResponseSchema,
} from './models.js';

import { subAgentsRequestSchema, subAgentsResponseSchema } from './subAgentsRouter.js';

import { subscriptionStatusSchema, subscriptionDeviceStartSchema, subscriptionDevicePollSchema, subscriptionModelsSchema, providersSchema, modelsSchema, verifiedModelsSchema } from './llmRouter.js';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

type Schema = z.ZodType<unknown>;

interface QueryParameterSpec {
  readonly name: string;
  readonly schema: Record<string, unknown>;
  readonly required?: boolean;
  readonly description?: string;
}

export interface RouteSpec {
  readonly method: HttpMethod;
  readonly path: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly description?: string;
  readonly requestBody?: Schema;
  readonly requestBodyRequired?: boolean;
  readonly requestBodyContentType?: string;
  readonly query?: readonly QueryParameterSpec[];
  readonly headers?: readonly QueryParameterSpec[];
  readonly pathParameterSchemas?: Readonly<Record<string, Record<string, unknown>>>;
  readonly responseContentType?: string;
  readonly responses: Readonly<Record<number, Schema | null>>;
}

const openApiContentSchema = z.object({ type: z.string() }).passthrough();
const metaProfilePathParameters = { name: z.toJSONSchema(metaProfileNameSchema) };
const openApiSendMessageRequestSchema = z
  .object({
    role: z.enum(['user', 'system', 'assistant', 'tool']).default('user'),
    content: z.union([z.string(), z.array(openApiContentSchema)]),
    extended_content: z.array(openApiContentSchema).optional(),
    run: z.boolean().default(true),
    sender: z.string().nullable().optional(),
    event_id: z.string().uuid().optional(),
  })
  .strict();
const openApiStartConversationRequestSchema = z
  .object({
    id: z.string().uuid().optional(),
    conversation_id: z.string().uuid().optional(),
    agent: z.unknown().optional(),
    agent_settings: z.unknown().optional(),
    agent_profile_id: z.string().uuid().nullable().optional(),
    agent_launch_additions: z.object({ system_message_suffix_append: z.string().max(32768).nullable().default(null), llm_profile_ref: z.string().min(1).nullable().default(null), skills: z.array(z.object({ name: z.string(), content: z.string() }).passthrough()).nullable().optional() }).strict().nullable().optional(),
    tool_module_qualnames: z.record(z.string(), z.string()).default({}),
    client_tools: z.array(z.unknown()).default([]),
    user_id: z.string().nullable().default(null),
    observability_metadata: observabilityMetadataSchema,
    observability_tags: observabilityTagsSchema,
    observability_span_name: observabilitySpanNameSchema,
    observability_parent_span_context: z.string().nullable().default(null),
    workspace: z.object({ kind: z.string().optional(), working_dir: z.string().optional() }).passthrough().optional(),
    initial_message: openApiSendMessageRequestSchema.optional(),
    persistence_dir: z.string().nullable().default('workspace/conversations'),
    max_iterations: z.number().int().positive().default(500),
    stuck_detection: z.boolean().default(true),
    title: z.string().nullable().optional(),
    tags: z.record(z.string(), z.string()).default({}),
    worktree: z.boolean().default(false),
    ...conversationCreationFields,
    secrets: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
const openApiEventSchema = z.object({ kind: z.string() }).passthrough();
const openApiEventPageSchema = z.object({ items: z.array(openApiEventSchema), next_page_id: z.string().nullable().default(null) }).strict();
const eventBatchSchema = z.array(openApiEventSchema.nullable());
const acceptedDeviationSchema = z.object({ detail: z.string(), accepted_deviation: z.literal(true), feature: z.string() }).strict();
const bashClearResponseSchema = z.object({ cleared_count: z.number().int().nonnegative() }).strict();


const observabilityHeaders: readonly QueryParameterSpec[] = ['Span-Name','Tags','Metadata','Parent-Span-Context'].map(name=>({name:`X-OpenHands-Observability-${name}`,schema:{type:'string'}}));
const toolCatalogSchema = z.object({tools:z.array(z.object({name:z.string()}).passthrough())});

const paginationQuery: readonly QueryParameterSpec[] = [
  { name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100 }, description: 'Maximum number of items to return.' },
  { name: 'page_id', schema: { type: 'string', nullable: true }, description: 'Opaque pagination cursor.' },
];
const eventSearchQuery: readonly QueryParameterSpec[] = [
  ...paginationQuery,
  { name: 'kind', schema: { type: 'string', nullable: true } },
  { name: 'source', schema: { type: 'string', nullable: true } },
  { name: 'body', schema: { type: 'string', nullable: true } },
  { name: 'sort_order', schema: { type: 'string', enum: ['TIMESTAMP', 'TIMESTAMP_DESC'] } },
  { name: 'timestamp__gte', schema: { type: 'string', format: 'date-time', nullable: true } },
  { name: 'timestamp__lt', schema: { type: 'string', format: 'date-time', nullable: true } },
];
const eventCountQuery: readonly QueryParameterSpec[] = eventSearchQuery.filter((parameter) => parameter.name !== 'limit' && parameter.name !== 'page_id' && parameter.name !== 'sort_order');
const idsQuery: readonly QueryParameterSpec[] = [{ name: 'ids', schema: { type: 'string' }, required: true, description: 'Comma-separated IDs.' }];
const conversationIdsQuery: QueryParameterSpec = {
  name: 'ids', required: true,
  schema: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 99 },
};
const fileUploadResultSchema = successSchema.extend({ file_size: z.number().int().nonnegative() });
const pathQuery: readonly QueryParameterSpec[] = [{ name: 'path', schema: { type: 'string' }, required: true, description: 'Filesystem path.' }];
const includeSkillsQuery: readonly QueryParameterSpec[] = [{ name: 'include_skills', schema: { type: 'boolean', default: false } }];
const statusQuery: readonly QueryParameterSpec[] = [{ name: 'status', schema: { type: 'string', nullable: true } }];
const conversationSortOrderQuery: readonly QueryParameterSpec[] = [{ name: 'sort_order', schema: { type: 'string', enum: ['CREATED_AT', 'UPDATED_AT', 'CREATED_AT_DESC', 'UPDATED_AT_DESC'] } }];
const includeHiddenQuery: readonly QueryParameterSpec[] = [{ name: 'include_hidden', schema: { type: 'boolean', default: false } }];
const refQuery: readonly QueryParameterSpec[] = [{ name: 'ref', schema: { type: 'string', nullable: true } }];
const commitQuery: readonly QueryParameterSpec[] = [{ name: 'commit', schema: { type: 'string', nullable: true, pattern: '^[0-9a-fA-F]{4,64}$' }, description: 'Optional commit SHA. Mutually exclusive with ref.' }];
const commitLimitQuery: readonly QueryParameterSpec[] = [{ name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 200 }, description: 'Maximum commits to return.' }];

const bashSearchQuery: readonly QueryParameterSpec[] = [
  { name: 'kind__eq', schema: { type: 'string', enum: ['BashCommand', 'BashOutput'], nullable: true } },
  { name: 'command_id__eq', schema: { type: 'string', format: 'uuid', nullable: true } },
  { name: 'timestamp__gte', schema: { type: 'string', format: 'date-time', nullable: true } },
  { name: 'timestamp__lt', schema: { type: 'string', format: 'date-time', nullable: true } },
  { name: 'order__gt', schema: { type: 'integer', nullable: true } },
  { name: 'sort_order', schema: { type: 'string', enum: ['TIMESTAMP', 'TIMESTAMP_DESC'], default: 'TIMESTAMP' } },
  ...paginationQuery,
];

const fileSearchSubdirsQuery: readonly QueryParameterSpec[] = [
  { name: 'path', schema: { type: 'string' }, required: true },
  { name: 'page_id', schema: { type: 'string', nullable: true } },
  { name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100 } },
  { name: 'include_hidden', schema: { type: 'boolean', default: false } },
];

const idListBodySchema = z.array(z.string());

const conversationBatchSchema = z.array(conversationInfoSchema.nullable());

export const routeSpecs = [
  { method: 'post', path: '/api/sub-agents', tags: ['Sub Agents'], summary: 'Discover read-only subagent definitions', requestBody: subAgentsRequestSchema, responses: { 200: subAgentsResponseSchema, 422: null } },
  { method: 'get', path: '/api/llm/providers', tags: ['LLM'], summary: 'List curated providers', responses: { 200: providersSchema } },
  { method: 'get', path: '/api/llm/models', tags: ['LLM'], summary: 'List curated models', query: [{ name: 'provider', schema: { type: 'string' }, description: 'Filter models by provider' }], responses: { 200: modelsSchema, 422: null } },
  { method: 'get', path: '/api/llm/models/verified', tags: ['LLM'], summary: 'List upstream verified models', responses: { 200: verifiedModelsSchema } },
  { method: 'get', path: '/api/llm/subscription/openai/models', tags: ['LLM'], summary: 'List ChatGPT subscription models', responses: { 200: subscriptionModelsSchema } },
  { method: 'get', path: '/api/llm/subscription/openai/status', tags: ['LLM'], summary: 'Get safe ChatGPT subscription status', responses: { 200: subscriptionStatusSchema } },
  { method: 'post', path: '/api/llm/subscription/openai/device/start', tags: ['LLM'], summary: 'Start ChatGPT device login', responses: { 200: subscriptionDeviceStartSchema } },
  { method: 'post', path: '/api/llm/subscription/openai/device/poll', tags: ['LLM'], summary: 'Poll ChatGPT device login', requestBody: subscriptionDevicePollSchema, responses: { 200: subscriptionStatusSchema, 422: null } },
  { method: 'post', path: '/api/llm/subscription/openai/logout', tags: ['LLM'], summary: 'Log out of ChatGPT subscription', responses: { 200: subscriptionStatusSchema } },
  { method: 'get', path: '/', tags: ['Server Details'], summary: 'Server info root', responses: { 200: serverInfoSchema } },
  { method: 'get', path: '/alive', tags: ['Server Details'], summary: 'Liveness check', responses: { 200: healthStatusSchema } },
  { method: 'get', path: '/health', tags: ['Server Details'], summary: 'Health check', responses: { 200: healthStatusSchema } },
  { method: 'get', path: '/ready', tags: ['Server Details'], summary: 'Readiness check', responses: { 200: healthStatusSchema, 503: healthStatusSchema } },
  { method: 'get', path: '/server_info', tags: ['Server Details'], summary: 'Server information', responses: { 200: serverInfoSchema } },

  { method: 'get', path: '/api/conversations/search', tags: ['Conversations'], summary: 'Search conversations', query: [...paginationQuery, ...statusQuery, ...conversationSortOrderQuery, ...includeSkillsQuery], responses: { 200: conversationPageSchema } },
  { method: 'get', path: '/api/conversations/count', tags: ['Conversations'], summary: 'Count conversations', query: statusQuery, responses: { 200: z.number().int().nonnegative() } },
  { method: 'get', path: '/api/conversations', tags: ['Conversations'], summary: 'Batch get conversations', query: [conversationIdsQuery, ...includeSkillsQuery], responses: { 200: conversationBatchSchema, 422: null } },
  { method: 'post', path: '/api/conversations', tags: ['Conversations'], summary: 'Start conversation', query: includeSkillsQuery, headers: observabilityHeaders, requestBody: openApiStartConversationRequestSchema, responses: { 200: conversationInfoSchema, 201: conversationInfoSchema, 429: null, 422: null } },
  { method: 'get', path: '/api/conversations/{conversation_id}', tags: ['Conversations'], summary: 'Get conversation', query: includeSkillsQuery, responses: { 200: conversationInfoSchema, 404: null } },
  { method: 'patch', path: '/api/conversations/{conversation_id}', tags: ['Conversations'], summary: 'Update conversation metadata', requestBody: updateConversationRequestSchema, responses: { 200: successSchema, 404: null } },
  { method: 'delete', path: '/api/conversations/{conversation_id}', tags: ['Conversations'], summary: 'Delete conversation', responses: { 200: successSchema, 404: null } },
  { method: 'get', path: '/api/conversations/{conversation_id}/agent_final_response', tags: ['Conversations'], summary: 'Get final agent response', responses: { 200: agentResponseResultSchema, 404: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/pause', tags: ['Conversations'], summary: 'Pause conversation', responses: { 200: successSchema, 404: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/interrupt', tags: ['Conversations'], summary: 'Interrupt conversation', responses: { 200: successSchema, 404: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/run', tags: ['Conversations'], summary: 'Run conversation', responses: { 200: successSchema, 404: null, 409: null, 429: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/goal', tags: ['Conversations'], summary: 'Start goal loop', requestBody: startGoalRequestSchema, responses: { 200: successSchema, 404: null, 409: null, 429: null, 501: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/goal/stop', tags: ['Conversations'], summary: 'Stop goal loop', responses: { 200: successSchema, 404: null, 501: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/goal/resume', tags: ['Conversations'], summary: 'Resume goal loop', responses: { 200: successSchema, 404: null, 409: null, 429: null, 501: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/secrets', tags: ['Conversations'], summary: 'Update keychain-backed conversation secrets', requestBody: updateSecretsRequestSchema, responses: { 200: successSchema, 400: null, 404: null } },

  { method: 'post', path: '/api/conversations/{conversation_id}/confirmation_policy', tags: ['Conversations'], summary: 'Accepted deviation: confirmation policy is intentionally unsupported', requestBody: setConfirmationPolicyRequestSchema, responses: { 410: acceptedDeviationSchema, 404: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/security_analyzer', tags: ['Conversations'], summary: 'Accepted deviation: security analyzer is intentionally unsupported', requestBody: setSecurityAnalyzerRequestSchema, responses: { 410: acceptedDeviationSchema, 404: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/ask_agent', tags: ['Conversations'], summary: 'Ask agent out of band', requestBody: askAgentRequestSchema, responses: { 200: askAgentResponseSchema, 404: null, 501: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/condense', tags: ['Conversations'], summary: 'Condense conversation (unsupported in agent-controlled mode)', responses: { 200: successSchema, 404: null, 409: z.object({ detail: z.string(), code: z.literal('agent_controlled_condensation').optional() }), 500: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/fork', tags: ['Conversations'], summary: 'Fork conversation', query: includeSkillsQuery, requestBody: forkConversationRequestSchema, requestBodyRequired: false, responses: { 201: conversationInfoSchema, 404: null, 409: null } },

  { method: 'get', path: '/api/conversations/{conversation_id}/events/search', tags: ['Events'], summary: 'Search conversation events', query: eventSearchQuery, responses: { 200: openApiEventPageSchema, 404: null } },
  { method: 'get', path: '/api/conversations/{conversation_id}/events/count', tags: ['Events'], summary: 'Count conversation events', query: eventCountQuery, responses: { 200: z.number().int().nonnegative(), 404: null } },
  { method: 'get', path: '/api/conversations/{conversation_id}/events', tags: ['Events'], summary: 'Batch get conversation events', query: idsQuery, requestBody: idListBodySchema, responses: { 200: eventBatchSchema, 404: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/events', tags: ['Events'], summary: 'Send a message', requestBody: openApiSendMessageRequestSchema, responses: { 200: sendMessageResponseSchema, 404: null, 429: null } },
  { method: 'get', path: '/api/conversations/{conversation_id}/events/{event_id}', tags: ['Events'], summary: 'Get conversation event', responses: { 200: openApiEventSchema, 404: null } },
  { method: 'post', path: '/api/conversations/{conversation_id}/events/respond_to_confirmation', tags: ['Events'], summary: 'Accepted deviation: confirmation responses are intentionally unsupported', requestBody: confirmationResponseRequestSchema, responses: { 410: acceptedDeviationSchema, 404: null } },

  { method: 'get', path: '/api/bash/bash_events/search', tags: ['Bash'], summary: 'Search bash events', query: bashSearchQuery, responses: { 200: bashEventPageSchema } },
  { method: 'get', path: '/api/bash/bash_events/{event_id}', tags: ['Bash'], summary: 'Get bash event', responses: { 200: bashEventSchema, 404: null } },
  { method: 'get', path: '/api/bash/bash_events', tags: ['Bash'], summary: 'Batch get bash events', query: [{ name: 'event_ids', schema: { type: 'string' }, required: true, description: 'Comma-separated event IDs.' }], requestBody: idListBodySchema, responses: { 200: z.array(bashEventSchema.nullable()) } },
  { method: 'post', path: '/api/bash/bash_commands/{command_id}/stop', tags: ['Bash'], summary: 'Stop one Bash command', responses: {200:successSchema,404:null,422:null} },
  { method: 'get', path: '/api/tools', tags: ['Tools'], summary: 'List usable tools', responses: {200:z.array(z.string())} },
  { method: 'get', path: '/api/tools/catalog', tags: ['Tools'], summary: 'List selectable tools', responses: {200:toolCatalogSchema} },
  { method: 'get', path: '/api/git/repositories/search', tags: ['Git'], summary: 'Search provider repositories', query: [
    {name:'provider',required:true,schema:{type:'string',enum:['github','gitlab','bitbucket']}},
    {name:'query',schema:{type:'string',nullable:true}},
    {name:'limit',schema:{type:'integer',minimum:1,maximum:100,default:100}},
    {name:'page_id',schema:{type:'string',nullable:true}},
  ], responses: {200:gitProviderRepositoryPageSchema,400:null,401:null,403:null,422:null,502:null,504:null} },
  { method: 'post', path: '/api/bash/start_bash_command', tags: ['Bash'], summary: 'Start bash command', requestBody: executeBashRequestSchema, responses: { 200: bashEventSchema } },
  { method: 'post', path: '/api/bash/execute_bash_command', tags: ['Bash'], summary: 'Execute bash command', requestBody: executeBashRequestSchema, responses: { 200: bashEventSchema } },
  { method: 'delete', path: '/api/bash/bash_events', tags: ['Bash'], summary: 'Clear bash events', responses: { 200: bashClearResponseSchema } },

  { method: 'get', path: '/api/settings/agent-schema', tags: ['Settings'], summary: 'Get agent settings schema', responses: { 200: settingsSchemaResponseSchema } },
  { method: 'get', path: '/api/settings/conversation-schema', tags: ['Settings'], summary: 'Get conversation settings schema', responses: { 200: settingsSchemaResponseSchema } },
  { method: 'get', path: '/api/settings', tags: ['Settings'], summary: 'Get current settings', responses: { 200: settingsResponseSchema } },
  { method: 'patch', path: '/api/settings', tags: ['Settings'], summary: 'Update settings', requestBody: settingsUpdateRequestSchema, responses: { 200: settingsResponseSchema, 422: null } },
  { method: 'post', path: '/api/settings/mcp/{settings_key}', tags: ['Settings'], summary: 'Create Mcp Server', requestBody: mcpServerSchema, responses: { 201: settingsResponseSchema, 422: null } },
  { method: 'patch', path: '/api/settings/mcp/{settings_key}', tags: ['Settings'], summary: 'Patch Mcp Server', requestBody: mcpServerPatchSchema, responses: { 200: settingsResponseSchema, 422: null } },
  { method: 'delete', path: '/api/settings/mcp/{settings_key}', tags: ['Settings'], summary: 'Delete Mcp Server', responses: { 200: settingsResponseSchema, 422: null } },
  { method: 'get', path: '/api/settings/secrets', tags: ['Settings'], summary: 'List secret metadata', query: [{ name: 'agent_profile_id', schema: { type: 'string', nullable: true } }], responses: { 200: secretsListResponseSchema, 400: null, 404: null, 503: null } },
  { method: 'put', path: '/api/settings/secrets', tags: ['Settings'], summary: 'Create or update a keychain-backed secret', description: 'Returns 422 if the secret name or value is invalid.', requestBody: secretCreateRequestSchema, responses: { 200: secretItemResponseSchema, 422: null } },
  { method: 'get', path: '/api/settings/secrets/{name}', tags: ['Settings'], summary: 'Get redacted secret metadata', description: 'Returns 422 if the secret name is invalid.', responses: { 200: secretItemResponseSchema, 404: null, 422: null } },
  { method: 'delete', path: '/api/settings/secrets/{name}', tags: ['Settings'], summary: 'Delete a keychain-backed secret', description: 'Returns 422 if the secret name is invalid.', responses: { 200: successSchema, 404: null, 422: null } },

  { method: 'get', path: '/api/profiles', tags: ['Profiles'], summary: 'List LLM profiles', responses: { 200: profileListResponseSchema } },
  { method: 'get', path: '/api/meta-profiles', tags: ['Meta-profiles'], summary: 'List meta-profiles', responses: { 200: metaProfileListResponseSchema, 400: null, 503: null } },
  { method: 'get', path: '/api/meta-profiles/{name}', tags: ['Meta-profiles'], summary: 'Get meta-profile', pathParameterSchemas: metaProfilePathParameters, responses: { 200: metaProfileDetailResponseSchema, 400: null, 404: null, 422: null } },
  { method: 'post', path: '/api/meta-profiles/{name}', tags: ['Meta-profiles'], summary: 'Save meta-profile', pathParameterSchemas: metaProfilePathParameters, requestBody: metaProfileSchema, responses: { 201: metaProfileMutationResponseSchema, 400: null, 409: null, 422: null, 503: null } },
  { method: 'delete', path: '/api/meta-profiles/{name}', tags: ['Meta-profiles'], summary: 'Delete meta-profile', pathParameterSchemas: metaProfilePathParameters, responses: { 200: metaProfileMutationResponseSchema, 400: null, 422: null, 503: null } },
  { method: 'post', path: '/api/meta-profiles/{name}/activate', tags: ['Meta-profiles'], summary: 'Activate meta-profile', pathParameterSchemas: metaProfilePathParameters, responses: { 200: metaProfileMutationResponseSchema, 400: null, 404: null, 422: null } },
  { method: 'get', path: '/api/profiles/{name}', tags: ['Profiles'], summary: 'Get LLM profile', responses: { 200: llmProfilePayloadSchema, 404: null } },
  { method: 'post', path: '/api/profiles', tags: ['Profiles'], summary: 'Create or update LLM profile', requestBody: llmProfilePayloadSchema, responses: { 201: llmProfilePayloadSchema, 422: null } },
  { method: 'post', path: '/api/profiles/{name}', tags: ['Profiles'], summary: 'Create or update LLM profile by name', requestBody: llmProfilePayloadSchema, responses: { 201: llmProfilePayloadSchema, 422: null } },
  { method: 'delete', path: '/api/profiles/{name}', tags: ['Profiles'], summary: 'Delete LLM profile', responses: { 200: profileMutationResponseSchema } },
  { method: 'post', path: '/api/profiles/{name}/rename', tags: ['Profiles'], summary: 'Rename LLM profile', requestBody: renameProfileRequestSchema, responses: { 200: profileMutationResponseSchema, 404: null, 409: null } },
  { method: 'post', path: '/api/profiles/{name}/activate', tags: ['Profiles'], summary: 'Activate LLM profile', responses: { 200: activateProfileResponseSchema, 404: null } },
  { method: 'post', path: '/api/profiles/{name}/validate', tags: ['Profiles'], summary: 'Validate LLM profile', requestBody: validateProfileRequestSchema, responses: { 200: validateProfileResponseSchema, 422: null } },

  { method: 'get', path: '/api/agent-profiles', tags: ['Agent Profiles'], summary: 'List agent profiles', responses: { 200: agentProfileListResponseSchema } },
  { method: 'get', path: '/api/agent-profiles/{name}', tags: ['Agent Profiles'], summary: 'Get agent profile', responses: { 200: agentProfilePayloadSchema, 404: null } },
  { method: 'post', path: '/api/agent-profiles', tags: ['Agent Profiles'], summary: 'Create or update agent profile', requestBody: agentProfilePayloadSchema, responses: { 201: agentProfilePayloadSchema, 422: null } },
  { method: 'post', path: '/api/agent-profiles/{name}', tags: ['Agent Profiles'], summary: 'Create or update agent profile by name', requestBody: agentProfilePayloadSchema, responses: { 201: agentProfilePayloadSchema, 422: null } },
  { method: 'delete', path: '/api/agent-profiles/{name}', tags: ['Agent Profiles'], summary: 'Delete agent profile', responses: { 200: profileMutationResponseSchema } },
  { method: 'post', path: '/api/agent-profiles/{name}/rename', tags: ['Agent Profiles'], summary: 'Rename agent profile', requestBody: renameProfileRequestSchema, responses: { 200: profileMutationResponseSchema, 404: null, 409: null } },
  { method: 'post', path: '/api/agent-profiles/{profile_id}/activate', tags: ['Agent Profiles'], summary: 'Activate agent profile', responses: { 200: activateProfileResponseSchema, 404: null } },
  { method: 'post', path: '/api/agent-profiles/{name}/materialize', tags: ['Agent Profiles'], summary: 'Materialize agent profile diagnostics', requestBody:z.object({profile:z.record(z.string(),z.unknown()).nullable().optional()}).strict(), requestBodyRequired:false, responses: { 200: agentProfileDiagnosticsSchema, 404: null, 422: null, 500: null, 503: null } },

  { method: 'post', path: '/api/skills', tags: ['Skills'], summary: 'Load available skills', requestBody: skillsRequestSchema, responses: { 200: skillsResponseSchema } },
  { method: 'get', path: '/api/skills/catalog', tags: ['Skills'], summary: 'List skills available to profile launches', responses: { 200: skillCatalogResponseSchema } },
  { method: 'post', path: '/api/skills/sync', tags: ['Skills'], summary: 'Sync public skills cache', responses: { 200: syncResponseSchema } },
  { method: 'post', path: '/api/skills/install', tags: ['Skills'], summary: 'Install local skill', requestBody: installSkillRequestSchema, responses: { 200: installedSkillResponseSchema, 400: null, 409: null, 422: null } },
  { method: 'get', path: '/api/skills/installed', tags: ['Skills'], summary: 'List installed skills', responses: { 200: installedSkillsListResponseSchema } },
  { method: 'get', path: '/api/skills/installed/{skill_name}', tags: ['Skills'], summary: 'Get installed skill', responses: { 200: installedSkillResponseSchema, 404: null } },
  { method: 'patch', path: '/api/skills/installed/{skill_name}', tags: ['Skills'], summary: 'Enable or disable installed skill', requestBody: updateSkillStateRequestSchema, responses: { 200: updateSkillStateResponseSchema, 404: null } },
  { method: 'delete', path: '/api/skills/installed/{skill_name}', tags: ['Skills'], summary: 'Uninstall skill', responses: { 200: uninstallSkillResponseSchema, 404: null } },
  { method: 'post', path: '/api/skills/installed/{skill_name}/refresh', tags: ['Skills'], summary: 'Refresh installed skill', responses: { 200: updateSkillResponseSchema, 404: null } },
  { method: 'get', path: '/api/skills/marketplace', tags: ['Skills'], summary: 'Get marketplace catalog', responses: { 200: marketplaceCatalogResponseSchema } },


  { method: 'get', path: '/api/git/changes', tags: ['Git'], summary: 'Get git changes', query: [...pathQuery, ...refQuery], responses: { 200: z.array(gitChangeSchema), 400: null } },
  { method: 'get', path: '/api/git/diff', tags: ['Git'], summary: 'Get git diff', query: [...pathQuery, ...refQuery, ...commitQuery], responses: { 200: gitDiffSchema, 400: null } },
  { method: 'get', path: '/api/git/commits', tags: ['Git'], summary: 'List recent commits', query: [...pathQuery, ...commitLimitQuery], responses: { 200: gitCommitsPageSchema, 400: null } },
  { method: 'get', path: '/api/git/commits/{sha}/changes', tags: ['Git'], summary: 'Get files changed by a commit', query: pathQuery, responses: { 200: z.array(gitChangeSchema), 400: null } },
  { method: 'get', path: '/api/git/changes/{path}', tags: ['Git'], summary: 'Get git changes for path', responses: { 200: z.array(gitChangeSchema), 400: null } },
  { method: 'get', path: '/api/git/diff/{path}', tags: ['Git'], summary: 'Get git diff for path', responses: { 200: gitDiffSchema, 400: null } },

  { method: 'post', path: '/api/file/upload', tags: ['File'], summary: 'Upload file', query: pathQuery, requestBody: z.unknown(), requestBodyRequired: true, requestBodyContentType: 'multipart/form-data', responses: { 200: fileUploadResultSchema, 400: null, 403: null } },
  { method: 'get', path: '/api/file/download', tags: ['File'], summary: 'Download file', responseContentType: 'application/octet-stream', query: pathQuery, responses: { 200: z.unknown(), 400: null, 403: null, 404: null } },
  { method: 'post', path: '/api/file/upload/{path}', tags: ['File'], summary: 'Upload file by path', responses: { 200: fileUploadResultSchema, 400: null, 403: null } },
  { method: 'get', path: '/api/file/download/{path}', tags: ['File'], summary: 'Download file by path', responseContentType: 'application/octet-stream', responses: { 200: z.unknown(), 400: null, 403: null, 404: null } },
  { method: 'get', path: '/api/file/home', tags: ['File'], summary: 'Get home and favorite directories', query: includeHiddenQuery, responses: { 200: homeResponseSchema } },
  { method: 'get', path: '/api/file/search_subdirs', tags: ['File'], summary: 'Search subdirectories', query: fileSearchSubdirsQuery, responses: { 200: subdirectoryPageSchema, 400: null, 403: null, 404: null } },
  { method: 'post', path: '/api/file/create_directory', tags: ['File'], summary: 'Create Directory', query: pathQuery, responses: { 200: successSchema, 422: null } },
] as const satisfies readonly RouteSpec[];

export interface OpenAPISchema {
  readonly openapi: string;
  readonly info: {
    readonly title: string;
    readonly version: string;
    readonly description: string;
  };
  readonly paths: Record<string, Record<string, unknown>>;
}

export function generateOpenApiSchema(): OpenAPISchema {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routeSpecs) {
    const path = paths[route.path] ?? {};
    path[route.method] = operationForRoute(route);
    paths[route.path] = path;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'OpenHands Agent Server',
      version: '0.1.0',
      description: 'OpenHands Agent Server - REST/WebSocket interface for OpenHands AI Agent',
    },
    paths,
  };
}

function operationForRoute(route: RouteSpec): Record<string, unknown> {
  return {
    tags: route.tags,
    summary: route.summary,
    ...(route.description === undefined ? {} : { description: route.description }),
    parameters: [...pathParameters(route.path, route.pathParameterSchemas), ...queryParameters(route.query ?? []), ...queryParameters(route.headers ?? []).map(parameter=>({...parameter,in:'header'}))],
    ...(route.requestBody === undefined ? {} : { requestBody: requestBodyObject(route) }),
    responses: Object.fromEntries(
      Object.entries(route.responses).map(([status, schema]) => [status, responseObject(schema, route.responseContentType)]),
    ),
  };
}

function pathParameters(path: string, schemas: RouteSpec['pathParameterSchemas'] = {}): Array<Record<string, unknown>> {
  return [...path.matchAll(/\{([^}]+)\}/gu)].map((match) => ({
    name: match[1],
    in: 'path',
    required: true,
    schema: schemas[match[1]!] ?? { type: 'string', format: match[1]?.endsWith('_id') ? 'uuid' : undefined },
  }));
}

function queryParameters(query: readonly QueryParameterSpec[]): Array<Record<string, unknown>> {
  return query.map((parameter) => ({
    name: parameter.name,
    in: 'query',
    required: parameter.required ?? false,
    ...(parameter.description === undefined ? {} : { description: parameter.description }),
    schema: parameter.schema,
  }));
}

function requestBodyObject(route: RouteSpec): Record<string, unknown> {
  const schema = route.requestBody as Schema;
  const contentType = route.requestBodyContentType ?? 'application/json';
  return {
    required: route.requestBodyRequired ?? true,
    content: {
      [contentType]: {
        schema: z.toJSONSchema(schema, { io: 'input' }),
      },
    },
  };
}

function responseObject(schema: Schema | null, contentType = 'application/json'): Record<string, unknown> {
  if (schema === null) {
    return { description: 'Error' };
  }
  return {
    description: 'Successful Response',
    content: Object.fromEntries([...new Set(['application/json', contentType])].map(mediaType =>
      [mediaType, { schema: z.toJSONSchema(schema) }])),
  };
}
