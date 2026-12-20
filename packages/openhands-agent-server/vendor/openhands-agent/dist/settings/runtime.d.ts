import { z } from 'zod';
export declare const conversationRuntimeSchema: z.ZodEnum<{
    local: "local";
    docker: "docker";
}>;
export declare const conversationContainerOptionsSchema: z.ZodObject<{
    memory: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    cpus: z.ZodDefault<z.ZodNullable<z.ZodNumber>>;
    browser: z.ZodDefault<z.ZodBoolean>;
}, z.core.$strict>;
export declare const conversationWorktreeOptionsSchema: z.ZodObject<{
    base: z.ZodDefault<z.ZodEnum<{
        ref: "ref";
        default_branch: "default_branch";
        head: "head";
    }>>;
    ref: z.ZodDefault<z.ZodNullable<z.ZodString>>;
    branch_prefix: z.ZodDefault<z.ZodString>;
}, z.core.$strict>;
export type ConversationRuntime = z.infer<typeof conversationRuntimeSchema>;
export type ConversationContainerOptions = z.input<typeof conversationContainerOptionsSchema>;
export type ConversationWorktreeOptions = z.input<typeof conversationWorktreeOptionsSchema>;
export declare const runtimeSettingsFields: {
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
};
