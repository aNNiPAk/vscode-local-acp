import { RequestError, type SessionUpdate } from '@agentclientprotocol/sdk';
import type { EditorBackend } from '../acp-agent/server.js';
import { toolUpdates, type ResponsePart, type ToolState } from './tool-updates.js';

interface CatalogEntry {
  sessionId: string;
  title: string;
  updatedAt: string;
  createdAt?: string;
  modelId?: string;
  archived?: boolean;
  active: boolean;
  responseState: number;
}

interface HistoryTurn {
  id: string;
  timestamp: number;
  text: string;
  assistant?: string;
  responseId?: string;
  responseTimestamp?: number;
  modelId?: string;
  cancelled?: boolean;
  pending?: boolean;
  tools?: ToolState[];
  parts?: ResponsePart[];
}

export interface CatalogPage {
  sessions?: CatalogEntry[];
  turn?: HistoryTurn;
  nextOffset?: number;
  revision?: string;
}

type ReadCatalog = (sessionId: string | undefined, offset: number, live?: boolean) => Promise<CatalogPage | undefined>;

export function createWorkspaceCatalog(workspace: string, read: ReadCatalog,
  bind: (sessionId: string) => Promise<boolean>): NonNullable<EditorBackend['catalog']> {
  return {
    async history(cwd, sessionId, offset) {
      if (cwd !== workspace) return undefined;
      const page = await read(sessionId, offset, true);
      return page && { ...page };
    },
    async list(cwd, cursor) {
      if (cwd !== workspace) return { sessions: [] };
      const offset = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && String(offset) !== cursor)) {
        throw RequestError.invalidParams(undefined, 'Invalid catalog cursor');
      }
      const page = await read(undefined, offset);
      if (!page?.sessions) throw RequestError.internalError(undefined, 'VS Code session catalog unavailable');
      return {
        sessions: page.sessions.map(({ sessionId, title, updatedAt, createdAt, modelId, archived, active, responseState }) =>
          ({ sessionId, cwd, title, updatedAt, _meta: { createdAt, modelId, archived, active, responseState } })),
        nextCursor: page.nextOffset === undefined ? undefined : String(page.nextOffset),
      };
    },
    async open(cwd, sessionId, signal) {
      if (cwd !== workspace) return undefined;
      const first = await read(sessionId, 0);
      if (!first || signal.aborted || !await bind(sessionId)) return undefined;
      return (async function* replay(): AsyncGenerator<SessionUpdate> {
        let offset = 0;
        let page: CatalogPage = first;
        const previousTools = new Map<string, ToolState>();
        while (!signal.aborted) {
          const turn = page.turn;
          if (turn) {
            yield { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: turn.text },
              _meta: { requestId: turn.id, timestamp: turn.timestamp, modelId: turn.modelId } };
            const parts = turn.parts ?? [
              ...(turn.assistant ? [{ kind: 'text' as const, index: 0, text: turn.assistant }] : []),
              ...(turn.tools ?? []).map((tool, index) => ({ kind: 'tool' as const, index: index + 1, tool })),
            ];
            for (const part of parts) {
              if (part.kind === 'tool') {
                yield* toolUpdates([part.tool], previousTools);
              } else if (part.text) {
                yield { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text },
                  _meta: { requestId: turn.id, responseId: turn.responseId, partIndex: part.index,
                    timestamp: turn.responseTimestamp, cancelled: turn.cancelled } };
              }
            }
          }
          if (page.nextOffset === undefined) return;
          if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) {
            throw RequestError.internalError(undefined, 'Invalid VS Code history offset');
          }
          offset = page.nextOffset;
          const next = await read(sessionId, offset);
          if (!next) throw RequestError.resourceNotFound();
          page = next;
        }
      })();
    },
  };
}
