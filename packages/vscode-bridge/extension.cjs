const vscode = require('vscode');
const { realpath, stat } = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

async function createBackend({ modelId, endpoint }) {
  const folders = vscode.workspace.workspaceFolders;
  if (vscode.env.remoteName || folders?.length !== 1 || folders[0].uri.scheme !== 'file') {
    throw Error('Open a single local workspace to start VS Code Local ACP.');
  }
  const folder = folders[0].uri;
  const cwd = await realpath(folder.fsPath);
  const root = path.resolve(__dirname, '../..');
  const { createWorkspaceCatalog } = await import(pathToFileURL(path.join(root, 'dist/vscode-bridge/catalog.js')).href);
  const { liveResponseUpdates } = await import(pathToFileURL(path.join(root, 'dist/vscode-bridge/tool-updates.js')).href);
  const command = (operation, id, turn, text) => vscode.commands.executeCommand(
    'workbench.action.chat.inspectChatModel', 'local-acp-session',
    operation, folder.toString(), id, turn, text, modelId, endpoint);
  const pending = new Set();
  return {
    async create(workspace) {
      if (workspace !== cwd) throw Error('Workspace does not match this VS Code window.');
      return command('create');
    },
    catalog: createWorkspaceCatalog(cwd, (id, offset, live) => vscode.commands.executeCommand(
      'workbench.action.chat.inspectChatModel', 'local-acp-catalog', folder.toString(), id, offset, live === true),
    id => command('attach', id)),
    async prompt(sessionId, content, signal, publish) {
      if (!content.length || content.some(part => part.type !== 'text')) throw Error('Expected a text message.');
      const text = content.map(part => part.text).join('\n\n');
      if (signal.aborted) return 'cancelled';
      if (pending.has(sessionId)) throw Error('A turn is already running in this VS Code session.');
      pending.add(sessionId);
      const turn = randomUUID();
      let complete = false;
      const previousText = new Map();
      const previousTools = new Map();
      try {
        const requestId = await command('submit', sessionId, turn, text);
        if (typeof requestId !== 'string' || !requestId) throw Error('Local Harness did not return a request ID.');
        await publish({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { 'vscode-local-acp': { requestId } },
        });
        while (!signal.aborted) {
          const response = await command('read', sessionId, turn);
          if (signal.aborted) break;
          if (!Array.isArray(response?.parts)) throw Error('The native response is unavailable.');
          for (const update of liveResponseUpdates(response.parts, previousText, previousTools)) {
            if (signal.aborted) break;
            await publish(update);
          }
          if (signal.aborted) break;
          if (response.complete) {
            complete = true;
            if (response.cancelled) return 'cancelled';
            if (response.failed) throw Error('Local Harness could not complete the turn.');
            return 'end_turn';
          }
          await delay(40, undefined, { signal });
        }
        return 'cancelled';
      } catch (error) {
        if (signal.aborted) return 'cancelled';
        throw error;
      } finally {
        try {
          if (!complete) await command('cancel', sessionId, turn);
        } finally {
          pending.delete(sessionId);
        }
      }
    },
  };
}

async function start(settings) {
  const { relay, pipe, modelId, endpoint } = settings;
  settings.setPhase?.('CONFIG');
  if (!relay || !path.isAbsolute(relay) || !/^vscode-local-acp-[a-f0-9]{32}$/.test(pipe ?? '') ||
      !modelId || !endpoint) throw Error('Expected relay path, pipe name, model ID, and endpoint.');
  if (!(await stat(relay)).isFile()) throw Error('Windows pipe relay is unavailable.');
  settings.setPhase?.('COPILOT');
  const copilot = vscode.extensions.getExtension('github.copilot-chat');
  await copilot?.activate();
  if (globalThis[Symbol.for('vscode-local-acp.redirect-guard.v1')] !== endpoint) {
    throw Error('The pinned Local ACP endpoint requires the Copilot redirect patch.');
  }
  const permissions = vscode.workspace.getConfiguration('chat.tools');
  settings.setPhase?.('PERMISSIONS');
  if (permissions.get('global.autoApprove') || permissions.get('terminal.enableAutoApprove')) {
    throw Error('Disable global and terminal auto-approval in the Local ACP profile.');
  }
  settings.setPhase?.('BACKEND');
  const backend = await createBackend(settings);
  settings.setPhase?.('MODEL');
  const confirmed = await vscode.commands.executeCommand('workbench.action.chat.inspectChatModel',
    'local-acp-validate-model', modelId, endpoint);
  if (!confirmed) throw Error('The configured Custom Endpoint model is unavailable.');
  settings.setPhase?.('LISTENER');
  const root = path.resolve(__dirname, '../..');
  const { listenOnWindowsPipePool } = await import(pathToFileURL(path.join(root, 'dist/acp-agent/windows-listener.js')).href);
  return listenOnWindowsPipePool(backend, relay, pipe, settings.diagnostics);
}

function activate(context) {
  let listener;
  let starting = false;
  const output = vscode.window.createOutputChannel('VS Code Local ACP');
  const write = line => output.appendLine(line);
  context.subscriptions.push(output);
  context.subscriptions.push(vscode.commands.registerCommand('vscode-local-acp.showDiagnostics', () => output.show(true)));
  context.subscriptions.push(vscode.commands.registerCommand('vscode-local-acp.start', async (automatic = false) => {
    if (listener || starting) return;
    starting = true;
    let started;
    let phase = 'INITIALIZE';
    try {
      const root = path.resolve(__dirname, '../..');
      const { beginDiagnostic } = await import(pathToFileURL(path.join(root, 'dist/acp-agent/diagnostics.js')).href);
      started = beginDiagnostic(write, 'vscode', 'bridge/start');
      const settings = {
        relay: process.env.LOCAL_ACP_RELAY, pipe: process.env.LOCAL_ACP_PIPE_NAME,
        modelId: process.env.LOCAL_ACP_MODEL_ID, endpoint: process.env.LOCAL_ACP_ENDPOINT,
        setPhase: value => { phase = value; },
        diagnostics: { write, debug: process.env.LOCAL_ACP_DEBUG === '1' },
      };
      for (let attempt = 0; ; attempt++) {
        try { listener = await start(settings); break; }
        catch (error) {
          const transient = error?.message === 'The configured Custom Endpoint model is unavailable.' ||
            error?.message === 'The pinned Local ACP endpoint requires the Copilot redirect patch.';
          if (!automatic || !transient || attempt >= 14) throw error;
          await delay(1000);
        }
      }
      started('ok');
      const stopped = beginDiagnostic(write, 'vscode', 'bridge/stop');
      context.subscriptions.push(listener);
      void listener.exited.then(code => {
        listener = undefined;
        stopped(code === 0 ? 'ok' : 'error', undefined, code === 0 ? undefined : code);
      }, () => {
        listener = undefined;
        stopped('error', undefined, 'RELAY_SPAWN_FAILED');
      });
    } catch (error) {
      const knownErrors = {
        'Expected relay path, pipe name, model ID, and endpoint.': 'INVALID_BRIDGE_CONFIGURATION',
        'Windows pipe relay is unavailable.': 'RELAY_UNAVAILABLE',
        'The pinned Local ACP endpoint requires the Copilot redirect patch.': 'COPILOT_PATCH_UNAVAILABLE',
        'Disable global and terminal auto-approval in the Local ACP profile.': 'AUTO_APPROVAL_ENABLED',
        'The configured Custom Endpoint model is unavailable.': 'MODEL_UNAVAILABLE',
      };
      const errorCode = knownErrors[error?.message] || `BRIDGE_START_${phase}_FAILED`;
      started?.('error', undefined, errorCode);
      void vscode.window.showErrorMessage('Local ACP could not start. Check the workspace, model, relay, and auto-approval settings.');
    } finally {
      starting = false;
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('vscode-local-acp.stop', () => listener?.dispose()));
  if (process.env.LOCAL_ACP_AUTO_START === '1') {
    void vscode.commands.executeCommand('vscode-local-acp.start', true);
  }
}

module.exports = { activate, start };
