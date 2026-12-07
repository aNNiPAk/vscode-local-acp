import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { listenOnWindowsPipe, listenOnWindowsPipePool } from '../dist/acp-agent/windows-listener.js';

const executable = process.env.LOCAL_ACP_TEST_RELAY || fileURLToPath(new URL(
  '../packages/windows-pipe/bin/Debug/net10.0-windows/WindowsPipe.exe', import.meta.url));
const pipeName = () => 'vscode-local-acp-' + randomBytes(16).toString('hex');

function launch(t, mode, name) {
  const process = spawn(executable, [mode, name], { windowsHide: true });
  const finished = once(process, 'close');
  // Attach an error handler even when the caller fails before awaiting close.
  void finished.catch(() => {});
  t.after(async () => {
    if (process.exitCode === null && process.signalCode === null) process.kill();
    await finished.catch(() => {});
  });
  return { process, finished };
}

test('the live Windows pipe grants access to the current SID only', { timeout: 10000 }, async t => {
  const { process, finished } = launch(t, 'check-acl', pipeName());
  let output = '';
  let diagnostics = '';
  process.stdout.on('data', chunk => { output += chunk; });
  process.stderr.on('data', chunk => { diagnostics += chunk; });
  assert.equal((await finished)[0], 0, diagnostics);
  assert.equal(output, '');
  assert.match(diagnostics, /allow rules match the current Windows user/);
});

test('two relay processes send ordered UTF-8 frames both ways over a real pipe', { timeout: 15000 }, async t => {
  const name = pipeName();
  const server = launch(t, 'listen', name);
  const client = launch(t, 'connect', name);
  const serverLines = createInterface({ input: server.process.stdout })[Symbol.asyncIterator]();
  const clientLines = createInterface({ input: client.process.stdout })[Symbol.asyncIterator]();

  client.process.stdin.write('первая строка\nвторая строка\n');
  assert.equal((await serverLines.next()).value, 'первая строка');
  assert.equal((await serverLines.next()).value, 'вторая строка');
  server.process.stdin.write('ответ\n');
  assert.equal((await clientLines.next()).value, 'ответ');
  client.process.stdin.end();
  assert.equal((await client.finished)[0], 0);
  assert.equal((await server.finished)[0], 0);
});

test('an unavailable VS Code bridge exits with an actionable diagnostic and clean stdout', { timeout: 12000 }, async t => {
  const { process, finished } = launch(t, 'connect', pipeName());
  let output = '';
  let diagnostics = '';
  process.stdout.on('data', chunk => { output += chunk; });
  process.stderr.on('data', chunk => { diagnostics += chunk; });
  assert.equal((await finished)[0], 1);
  assert.equal(output, '');
  assert.match(diagnostics, /VS Code Local ACP is unavailable.*Start Bridge/);
});

test('ACP CLI reaches the editor-side server and streams a turn over the pipe', { timeout: 15000 }, async t => {
  const name = pipeName();
  const workspace = fileURLToPath(new URL('./workspace/', import.meta.url));
  const diagnostics = [];
  const nativeId = 'vscode-chat-session://local/Zml4dHVyZQ';
  const listener = listenOnWindowsPipe({
    async create() { return nativeId; },
    async prompt(sessionId, content, _signal, publish) {
      assert.equal(sessionId, nativeId);
      if (content[0].text === 'fail') throw Error('private-error-details');
      await publish({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pipe reply' } });
      return 'end_turn';
    },
  }, executable, name, { write: line => diagnostics.push(line) });
  t.after(() => listener.dispose());
  const entry = fileURLToPath(new URL('../dist/acp-agent/cli.js', import.meta.url));
  const child = spawn(process.execPath, [entry, executable, name, '--debug'], { windowsHide: true });
  let transportDiagnostics = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { transportDiagnostics += chunk; });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  t.after(async () => {
    child.stdin.end();
    await exited.catch(() => {});
  });
  const updates = [];
  const client = new ClientSideConnection(() => ({
    sessionUpdate(event) { updates.push(event); },
    requestPermission() { throw Error('Unexpected permission request'); },
  }), ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const hello = await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  assert.equal(hello.protocolVersion, PROTOCOL_VERSION);
  const { sessionId } = await client.newSession({ cwd: workspace, mcpServers: [] });
  const result = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'private-request-content' }] });
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(updates[0].update.content.text, 'pipe reply');
  await assert.rejects(client.prompt({ sessionId, prompt: [{ type: 'text', text: 'fail' }] }));
  await assert.rejects(client.prompt({ sessionId: 'vscode-chat-session://local/untrusted', prompt: [] }));
  child.stdin.end();
  assert.equal((await exited)[0], 0);
  assert.equal(await listener.exited, 0);
  assert.doesNotMatch(diagnostics.join('\n') + transportDiagnostics, /private-|pipe reply|untrusted/);
  const [transport] = transportDiagnostics.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(transport.component, 'transport');
  assert.equal(transport.status, 'ok');
  const records = diagnostics.map(line => JSON.parse(line));
  assert.deepEqual(records.map(({ operation, status, sessionId }) => [operation, status, sessionId]), [
    ['initialize', 'ok', undefined],
    ['session/new', 'ok', nativeId],
    ['session/prompt', 'ok', nativeId],
    ['session/prompt', 'error', nativeId],
    ['session/prompt', 'error', undefined],
  ]);
  assert.equal(records[3].errorCode, 'BACKEND_ERROR');
  assert.equal(new Set(records.map(event => event.requestId)).size, records.length);
  assert.ok(records.every(event => Number.isFinite(Date.parse(event.timestamp)) && event.latencyMs >= 0));
});

test('a thread and the catalog use the pipe concurrently and a closed reader can reconnect', { timeout: 15000 }, async t => {
  const name = pipeName();
  const workspace = fileURLToPath(new URL('./workspace/', import.meta.url));
  const pool = listenOnWindowsPipePool({
    async create() { return 'active-thread'; },
    catalog: {
      async list(cwd) { return { sessions: [{ sessionId: 'active-thread', cwd }] }; },
      async open() { return undefined; },
    },
    async prompt(sessionId, _content, _signal, publish) {
      assert.equal(sessionId, 'active-thread');
      await publish({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still open' } });
      return 'end_turn';
    },
  }, executable, name);
  t.after(async () => { pool.dispose(); await pool.exited; });
  const connect = async () => {
    const relay = launch(t, 'connect', name);
    const updates = [];
    const client = new ClientSideConnection(() => ({
      sessionUpdate(message) { updates.push(message); },
      requestPermission() { throw Error('Unexpected permission request'); },
    }), ndJsonStream(Writable.toWeb(relay.process.stdin), Readable.toWeb(relay.process.stdout)));
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    return {
      client, updates,
      async close() { relay.process.stdin.end(); assert.equal((await relay.finished)[0], 0); },
    };
  };
  const thread = await connect();
  const { sessionId } = await thread.client.newSession({ cwd: workspace, mcpServers: [] });
  const additionalThreads = [];
  for (let i = 0; i < 4; i++) additionalThreads.push(await connect());
  for (let i = 0; i < 2; i++) {
    const catalog = await connect();
    assert.equal((await catalog.client.listSessions({ cwd: workspace })).sessions[0].sessionId, sessionId);
    await catalog.close();
  }
  const result = await thread.client.prompt({ sessionId, prompt: [{ type: 'text', text: 'continue' }] });
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(thread.updates[0].update.content.text, 'still open');
  for (const other of additionalThreads) await other.close();
  await thread.close();
});

test('the pool keeps working with a relay that does not announce connections', {
  timeout: 15000, skip: !process.env.LOCAL_ACP_LEGACY_RELAY,
}, async t => {
  const name = pipeName();
  const workspace = fileURLToPath(new URL('./workspace/', import.meta.url));
  const pool = listenOnWindowsPipePool({
    async create() { return 'legacy'; },
    async prompt() { return 'end_turn'; },
  }, process.env.LOCAL_ACP_LEGACY_RELAY, name);
  t.after(async () => { pool.dispose(); await pool.exited; });
  for (let i = 0; i < 3; i++) {
    const relay = launch(t, 'connect', name);
    const client = new ClientSideConnection(() => ({
      sessionUpdate() {},
      requestPermission() { throw Error('Unexpected permission request'); },
    }), ndJsonStream(Writable.toWeb(relay.process.stdin), Readable.toWeb(relay.process.stdout)));
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    assert.equal((await client.newSession({ cwd: workspace, mcpServers: [] })).sessionId, 'legacy');
    relay.process.stdin.end();
    assert.equal((await relay.finished)[0], 0);
  }
});
