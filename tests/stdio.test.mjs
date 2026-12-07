import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

const cwd = fileURLToPath(new URL('./workspace/', import.meta.url));
const fixture = fileURLToPath(new URL('../dist/test-harness/stdio.js', import.meta.url));

function connect(t, onUpdate = () => {}, entry = fixture) {
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  t.after(async () => { child.stdin.end(); await exit; });
  return new ClientSideConnection(() => ({
    sessionUpdate: onUpdate,
    requestPermission() { throw Error('Unexpected permission request'); },
  }), ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
}

const initialize = client => client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
const create = client => client.newSession({ cwd, mcpServers: [] });
const prompt = (client, sessionId) => client.prompt({ sessionId, prompt: [{ type: 'text', text: 'transport test' }] });

test('handshake, session identity, ordered streaming and final response over stdio', async t => {
  const events = [];
  const client = connect(t, e => events.push([e.sessionId, e.update.content.text]));
  assert.equal((await initialize(client)).protocolVersion, PROTOCOL_VERSION);
  const a = await create(client);
  const b = await create(client);
  assert.notEqual(a.sessionId, b.sessionId);
  for (const id of [a.sessionId, b.sessionId, a.sessionId]) {
    assert.equal((await prompt(client, id)).stopReason, 'end_turn');
    assert.deepEqual(events.splice(0), [[id, 'first'], [id, 'second']]);
  }
});

test('cancel a running turn and release session for subsequent use', async t => {
  let cancel = true;
  const client = connect(t, async e => {
    if (cancel) {
      cancel = false;
      await client.cancel({ sessionId: e.sessionId });
    }
  });
  await initialize(client);
  const { sessionId } = await create(client);
  assert.equal((await prompt(client, sessionId)).stopReason, 'cancelled');
  assert.equal((await prompt(client, sessionId)).stopReason, 'end_turn');
});

test('reject invalid workspace and foreign session', async t => {
  const client = connect(t);
  await initialize(client);
  await assert.rejects(client.newSession({ cwd: '.', mcpServers: [] }));
  await assert.rejects(prompt(client, 'unknown'));
});

test('ordinary BB sessions skip the bundled dynamic-tool declaration and reject other MCP servers', async t => {
  const client = connect(t);
  await initialize(client);
  const bridge = { name: 'bb-bridge', command: process.execPath, args: [], env: [] };
  await assert.rejects(client.newSession({ cwd, mcpServers: [{ ...bridge, name: 'unrelated' }] }));
  await assert.rejects(client.newSession({ cwd, mcpServers: [bridge], additionalDirectories: [cwd] }));
  const created = await client.newSession({ cwd, mcpServers: [bridge] });
  assert.deepEqual(created._meta, { bbDynamicToolsImported: false });
  assert.equal((await prompt(client, created.sessionId)).stopReason, 'end_turn');
});

const catalogFixture = fileURLToPath(new URL('./catalog-fixture.mjs', import.meta.url));

test('list native IDs and replay history before continuing the original session', async t => {
  const events = [];
  const client = connect(t, e => events.push([e.sessionId, e.update.sessionUpdate, e.update.content.text]), catalogFixture);
  const { agentCapabilities } = await initialize(client);
  assert.equal(agentCapabilities.loadSession, true);
  assert.deepEqual(agentCapabilities.sessionCapabilities.list, {});
  const first = await client.listSessions({ cwd });
  const second = await client.listSessions({ cwd, cursor: first.nextCursor });
  assert.deepEqual([...first.sessions, ...second.sessions].map(s => s.sessionId), ['preexisting-1', 'preexisting-2']);
  const { sessionId } = first.sessions[0];
  await client.loadSession({ cwd, sessionId, mcpServers: [] });
  assert.deepEqual(events.splice(0), [
    [sessionId, 'user_message_chunk', 'original question'],
    [sessionId, 'agent_message_chunk', 'original answer'],
  ]);
  assert.equal((await prompt(client, sessionId)).stopReason, 'end_turn');
  assert.deepEqual(events, [[sessionId, 'agent_message_chunk', sessionId]]);
});

test('do not replay or bind a catalog session from another workspace', async t => {
  const events = [];
  const client = connect(t, e => events.push(e), catalogFixture);
  await initialize(client);
  const outside = fileURLToPath(new URL('../', import.meta.url));
  assert.deepEqual((await client.listSessions({ cwd: outside })).sessions, []);
  const sessionId = 'preexisting-1';
  await assert.rejects(client.loadSession({ cwd: outside, sessionId, mcpServers: [] }));
  await assert.rejects(prompt(client, sessionId));
  assert.deepEqual(events, []);
});
