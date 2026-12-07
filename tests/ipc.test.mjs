import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { TestProcessTransport } from '../dist/ipc-protocol/transport.js';

test('editor disconnect rejects the active turn and prevents session replacement', async () => {
  const editor = fork(new URL('../dist/test-harness/fixture-editor.js', import.meta.url), {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const exit = once(editor, 'exit');
  try {
    const backend = new TestProcessTransport(editor);
    const id = await backend.create(process.cwd());
    await assert.rejects(backend.prompt(id, [], new AbortController().signal, async () => {
      editor.disconnect();
    }), /disconnected/);
    await assert.rejects(backend.create(process.cwd()), /unavailable/);
  } finally {
    if (editor.connected) editor.disconnect();
    await exit;
  }
});
