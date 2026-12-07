import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { Frame, Reply, Request } from '../ipc-protocol/transport.js';

const turns = new Map<string, AbortController>();
const sessions = new Set<string>();
function send(id: string, body: Reply) {
  if (process.connected) process.send!({ version: 1, id, body } satisfies Frame<Reply>);
}
process.on('disconnect', () => { for (const turn of turns.values()) turn.abort(); });
process.on('message', async ({ id, version, body }: Frame<Request>) => {
  if (version !== 1) throw new Error('Unsupported test protocol version');
  if (body.kind === 'create') {
    const sessionId = randomUUID();
    sessions.add(sessionId);
    send(id, { kind: 'created', sessionId });
    return;
  }
  if (body.kind === 'cancel') {
    turns.get(id)?.abort();
    return;
  }
  if (!sessions.has(body.sessionId)) throw new Error('Unknown test session');
  const controller = new AbortController();
  turns.set(id, controller);
  try {
    let seq = 0;
    for (const text of ['first', 'second']) {
      send(id, { kind: 'update', seq: ++seq,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
      await setTimeout(75, undefined, { signal: controller.signal });
    }
    send(id, { kind: 'finished', reason: 'end_turn' });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    send(id, { kind: 'finished', reason: 'cancelled' });
  } finally {
    turns.delete(id);
  }
});
