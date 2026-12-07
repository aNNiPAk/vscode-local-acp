import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { serve } from '../dist/acp-agent/server.js';
import { RequestError } from '@agentclientprotocol/sdk';

const workspace = await realpath(fileURLToPath(new URL('./workspace/', import.meta.url)));
const primary = process.env.LOCAL_ACP_IMPORT_FIXTURE === '1'
  ? 'vscode-chat-session://local/YWNwLWZpeHR1cmU' : 'preexisting-1';
const sessionIds = [primary, 'preexisting-2'];
const chunk = (sessionUpdate, text) => ({ sessionUpdate, content: { type: 'text', text } });

serve({
  async create() { throw Error('Opening the catalog must not create a replacement'); },
  catalog: {
    async list(cwd, cursor) {
      if (cwd !== workspace) return { sessions: [] };
      if (cursor !== undefined && cursor !== 'page-2') throw RequestError.invalidParams();
      const sessionId = sessionIds[cursor === undefined ? 0 : 1];
      return { sessions: [{ sessionId, cwd }], nextCursor: cursor === undefined ? 'page-2' : undefined };
    },
    async open(cwd, sessionId) {
      if (cwd !== workspace || !sessionIds.includes(sessionId)) return undefined;
      return (async function* () {
        const _meta = { requestId: 'original-request' };
        yield { ...chunk('user_message_chunk', 'original question'), _meta };
        yield { ...chunk('agent_message_chunk', 'original answer'), _meta };
      })();
    },
  },
  async prompt(sessionId, _prompt, _signal, publish) {
    await publish(chunk('agent_message_chunk', sessionId));
    return 'end_turn';
  },
}, process.stdin, process.stdout);
