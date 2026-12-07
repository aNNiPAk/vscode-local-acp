import assert from 'node:assert/strict';
import test from 'node:test';
import { liveResponseUpdates, toolUpdates } from '../dist/vscode-bridge/tool-updates.js';
import { createWorkspaceCatalog } from '../dist/vscode-bridge/catalog.js';

test('one native snapshot emits text and tool events in order with no replayed prefixes', () => {
  const text = new Map();
  const tools = new Map();
  const before = { kind: 'text', index: 0, text: 'before ' };
  const call = { kind: 'tool', index: 1, tool: { id: 'ordered', name: 'list', status: 'in_progress', stage: 'running' } };
  const after = { kind: 'text', index: 2, text: 'after' };
  const initial = [...liveResponseUpdates([before, call, after], text, tools)];
  assert.deepEqual(initial.map(e => e.sessionUpdate), ['agent_message_chunk', 'tool_call', 'agent_message_chunk']);
  assert.equal(initial[0].content.text + initial[2].content.text, 'before after');
  const completed = { ...call, tool: { ...call.tool, status: 'completed', stage: 'finished' } };
  const next = [{ ...before }, completed, { ...after, text: 'afterward' }];
  const updates = [...liveResponseUpdates(next, text, tools)];
  assert.deepEqual(updates.map(e => e.sessionUpdate), ['tool_call_update', 'agent_message_chunk']);
  assert.equal(updates[1].content.text, 'ward');
  assert.deepEqual([...liveResponseUpdates(next, text, tools)], []);
  assert.throws(() => [...liveResponseUpdates([before, completed], text, tools)], /response was rewritten/);
});

test('the same native tool ID reports its state transitions once', () => {
  const previous = new Map();
  const initial = { id: 'native-id', name: 'tool', status: 'pending', stage: 'awaiting-confirmation' };
  const denied = { ...initial, status: 'failed', stage: 'denied' };
  assert.deepEqual([...toolUpdates([initial], previous)], [{
    sessionUpdate: 'tool_call', toolCallId: initial.id, title: initial.name, name: initial.name,
    status: 'pending', _meta: { vscodeStage: 'awaiting-confirmation' },
  }]);
  assert.deepEqual([...toolUpdates([initial], previous)], []);
  assert.deepEqual([...toolUpdates([denied], previous)], [{
    sessionUpdate: 'tool_call_update', toolCallId: initial.id,
    status: 'failed', _meta: { vscodeStage: 'denied' },
  }]);
  assert.deepEqual([...toolUpdates([denied], previous)], []);
});

test('history retains native response part order and the text result stored for a tool', async () => {
  const completed = { id: 'call', name: 'read', status: 'completed', stage: 'historical', resultText: 'result' };
  const catalog = createWorkspaceCatalog('workspace', async () => ({
    turn: { id: 'turn', timestamp: 1, text: 'question', parts: [
      { kind: 'text', index: 0, text: 'before' },
      { kind: 'tool', index: 1, tool: completed },
      { kind: 'text', index: 2, text: 'after' },
    ] },
  }), async () => true);
  const updates = [];
  const replay = await catalog.open('workspace', 'session', new AbortController().signal);
  for await (const update of replay) updates.push(update);
  assert.deepEqual(updates.map(update => update.sessionUpdate), [
    'user_message_chunk', 'agent_message_chunk', 'tool_call', 'agent_message_chunk',
  ]);
  assert.equal(updates[1].content.text, 'before');
  assert.equal(updates[2].content[0].content.text, 'result');
  assert.equal(updates[3].content.text, 'after');
  assert.equal(updates[3]._meta.partIndex, 2);
});
