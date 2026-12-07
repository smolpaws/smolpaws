import type { AgentEvent } from './types.js';

export const INTAKE_RECEIPT_WINDOW = 100;

function messageRole(event: AgentEvent): unknown {
  return (event.llm_message as { role?: unknown } | null)?.role;
}

function isAgentResponse(event: AgentEvent): boolean {
  return event.source === 'agent' && (event.kind === 'ActionEvent' ||
    (event.kind === 'MessageEvent' && messageRole(event) === 'assistant'));
}

/** Match the SDK's completed request boundary using only evidence present in this ordered window. */
export function hasProcessedIntake(events: readonly AgentEvent[], intakeEventId: string): boolean {
  const user = events.findIndex(event => event.id === intakeEventId && event.kind === 'MessageEvent' &&
    event.source === 'user' && messageRole(event) === 'user');
  if (user < 0) return false;
  const positions = new Map(events.map((event, index) => [event.id, index]));
  return events.some((marker, index) => {
    if (marker.kind !== 'ConversationStateUpdateEvent' || marker.source !== 'environment' || marker.key !== 'llm_request_boundary') return false;
    const boundary = marker.value as { version?: unknown; input_event_id?: unknown; response_event_ids?: unknown } | null;
    if (boundary?.version !== 1 || typeof boundary.input_event_id !== 'string' || Object.keys(boundary).length !== 3) return false;
    const input = positions.get(boundary.input_event_id);
    if (input === undefined || input < user || input >= index) return false;
    const ids = boundary.response_event_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > events.length || new Set(ids).size !== ids.length) return false;

    let hasAgentResponse = false;
    for (const id of ids) {
      const position = typeof id === 'string' ? positions.get(id) : undefined;
      if (position === undefined || position <= index) return false;
      const event = events[position]!;
      if (isAgentResponse(event)) hasAgentResponse = true;
      else if (event.kind !== 'MessageEvent' || event.source !== 'environment' || messageRole(event) !== 'user') return false;
    }
    return hasAgentResponse;
  });
}
