import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { ContentBlock, SessionUpdate, StopReason } from '@agentclientprotocol/sdk';
import type { EditorBackend } from '../acp-agent/server.js';

// Process IPC is used only by the transport test runner. Version and request
// identity are also checked on replies before dispatch to an active turn.
export type Request =
  | { kind: 'create'; workspace: string }
  | { kind: 'prompt'; sessionId: string; content: ContentBlock[] }
  | { kind: 'cancel' };
export type Reply =
  | { kind: 'created'; sessionId: string }
  | { kind: 'update'; seq: number; update: SessionUpdate }
  | { kind: 'finished'; reason: StopReason };
export interface Frame<T> { version: 1; id: string; body: T }

interface Pending {
  receive(reply: Reply): void;
  fail(error: Error): void;
}

export class TestProcessTransport implements EditorBackend {
  private pending = new Map<string, Pending>();
  private disconnected = false;

  constructor(private child: ChildProcess) {
    child.on('message', (frame: Frame<Reply>) => {
      if (frame?.version !== 1 || !frame.body || !this.pending.has(frame.id)) {
        this.close();
        return;
      }
      this.pending.get(frame.id)!.receive(frame.body);
    });
    child.on('error', () => this.close());
    child.on('disconnect', () => this.close());
  }

  private close() {
    this.disconnected = true;
    for (const request of this.pending.values()) request.fail(new Error('Editor transport disconnected'));
    this.pending.clear();
    if (this.child.connected) this.child.disconnect();
  }

  private send(id: string, body: Request) {
    this.child.send({ version: 1, id, body } satisfies Frame<Request>, error => {
      if (error) this.close();
    });
  }

  private async request<T>(body: Request, handle: (reply: Reply, finish: (value: T) => void) => void,
    signal?: AbortSignal): Promise<T> {
    if (this.disconnected || !this.child.connected) throw new Error('Editor transport unavailable');
    const id = randomUUID();
    const cancel = () => this.send(id, { kind: 'cancel' });
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, { receive: reply => handle(reply, resolve), fail: reject });
        this.send(id, body);
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.pending.delete(id);
    }
  }

  create(workspace: string) {
    return this.request<string>({ kind: 'create', workspace }, (reply, finish) => {
      if (reply.kind === 'created') finish(reply.sessionId);
      else this.close();
    });
  }

  prompt(sessionId: string, content: ContentBlock[], signal: AbortSignal,
    publish: (update: SessionUpdate) => Promise<void>) {
    let seq = 0;
    let published = Promise.resolve();
    return this.request<StopReason>({ kind: 'prompt', sessionId, content }, (reply, finish) => {
      if (reply.kind === 'update' && reply.seq === ++seq) {
        published = published.then(() => publish(reply.update)).catch(() => this.close());
      } else if (reply.kind === 'finished') {
        void published.then(() => finish(reply.reason));
      } else {
        this.close();
      }
    }, signal);
  }
}
