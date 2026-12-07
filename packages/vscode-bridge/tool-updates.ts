import type { SessionUpdate, ToolCallStatus } from '@agentclientprotocol/sdk';

export interface ToolState {
  id: string;
  name: string;
  status: ToolCallStatus;
  stage: string;
  resultText?: string;
}

export type ResponsePart =
  | { kind: 'text'; index: number; text: string }
  | { kind: 'tool'; index: number; tool: ToolState };

export function* liveResponseUpdates(parts: readonly ResponsePart[],
  sentText: Map<number, string>, sentTools: Map<string, ToolState>): Generator<SessionUpdate> {
  const text = new Map(parts.flatMap(part => part.kind === 'text' ? [[part.index, part.text] as const] : []));
  for (const [index, previous] of sentText) {
    if (!text.get(index)?.startsWith(previous)) throw Error('The native response was rewritten.');
  }
  for (const part of parts) {
    if (part.kind === 'tool') {
      yield* toolUpdates([part.tool], sentTools);
    } else {
      const previous = sentText.get(part.index) ?? '';
      if (part.text.length > previous.length) {
        sentText.set(part.index, part.text);
        yield { sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: part.text.slice(previous.length) } };
      }
    }
  }
}

/** Native IDs are stable for one response, including after serialization. */
export function* toolUpdates(states: readonly ToolState[], previous: Map<string, ToolState>): Generator<SessionUpdate> {
  for (const state of states) {
    const { id, name, status, stage, resultText } = state;
    const last = previous.get(id);
    if (last?.status === status && last.stage === stage && last.resultText === resultText) continue;
    previous.set(id, state);
    const content = resultText ? [{ type: 'content' as const, content: { type: 'text' as const, text: resultText } }] : undefined;
    const fields = { toolCallId: id, status, _meta: { vscodeStage: stage }, ...(content && { content }) };
    if (!last) {
      yield { sessionUpdate: 'tool_call', ...fields, title: name, name };
    } else {
      yield { sessionUpdate: 'tool_call_update', ...fields };
    }
  }
}
