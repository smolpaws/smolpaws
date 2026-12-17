import { type RootSpan } from '../observability/index.js';
import type { WorkspaceCompletionRegistration } from '../workspace/completion-callback.js';
import type { ConversationState } from './state.js';
export declare abstract class ConversationLifecycle {
    abstract readonly state: ConversationState;
    protected abstract readonly workspace: WorkspaceCompletionRegistration | undefined;
    protected abstract readonly rootSpan: RootSpan | null;
    private cleanupState;
    get cleanupInitiated(): boolean;
    get cleanupComplete(): boolean;
    close(): void;
}
