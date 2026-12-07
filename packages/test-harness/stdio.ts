import { fork } from 'node:child_process';
import { serve } from '../acp-agent/server.js';
import { TestProcessTransport } from '../ipc-protocol/transport.js';

const child = fork(new URL('./fixture-editor.js', import.meta.url), {
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
});
const acp = serve(new TestProcessTransport(child), process.stdin, process.stdout);
void acp.closed.then(() => { if (child.connected) child.disconnect(); });
