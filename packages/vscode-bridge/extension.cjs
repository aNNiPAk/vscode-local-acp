const vscode = require('vscode');
const { open, realpath, stat } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const maxAttachmentBytes = 256 * 1024;
const runtimeRoot = existsSync(path.join(__dirname, 'dist')) ? __dirname : path.resolve(__dirname, '../..');

async function readTextAttachment(file, start, end) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxAttachmentBytes) {
      throw Error('Text attachments require a regular file no larger than 256 KiB.');
    }
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      throw Error('The attached file changed while being read. Try again.');
    }
    const data = buffer.subarray(0, length);
    if (data.includes(0)) throw Error('Binary files cannot be attached as text.');
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      throw Error('The selected file is not valid UTF-8. Attach it as a link instead.');
    }
    if (start === undefined) return text;
    const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
    if (end > lines.length) throw Error('The attachment line range exceeds the file length.');
    return lines.slice(start - 1, end).join('');
  } finally {
    await handle.close();
  }
}

async function promptContext(content, roots, includeFileContents) {
  const attachments = content.filter(part => part.type !== 'text');
  if (attachments.length > 32) throw Error('A prompt can attach at most 32 items.');
  let bytes = 0;
  const textAttachment = (name, text) => {
    bytes += Buffer.byteLength(text, 'utf8');
    if (bytes > maxAttachmentBytes) throw Error('Embedded text exceeds 256 KiB per prompt.');
    return { kind: 'text', name: name.slice(0, 120), text };
  };
  return Promise.all(attachments.map(async part => {
    if (part.type === 'resource' && typeof part.resource?.text === 'string') {
      const { uri, text } = part.resource;
      const name = new URL(uri).pathname.split('/').filter(Boolean).at(-1) || 'Attached text';
      return textAttachment(name, text);
    }
    if (part.type !== 'resource_link') throw Error('Unsupported attachment type.');
    const { uri } = part;
    const url = new URL(uri);
    if (url.protocol !== 'file:' || url.host || url.search) throw Error('Expected a local workspace file link.');
    const range = url.hash && /^#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(url.hash);
    if (url.hash && !range) throw Error('Expected a file link with #L10 or #L10-L20.');
    const start = range ? Number(range[1]) : undefined;
    const end = range ? Number(range[2] ?? range[1]) : undefined;
    if (range && (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end >= 2147483647)) {
      throw Error('Invalid file line range.');
    }
    url.hash = '';
    const file = await realpath(fileURLToPath(url));
    const contained = roots.some(root => {
      const relative = path.relative(root, file);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    if (!contained) throw Error('Links must point inside the current workspace.');
    const info = await stat(file);
    if (info.isDirectory() && !range) return { kind: 'directory', uri: pathToFileURL(file).href };
    if (!info.isFile()) throw Error('Expected a file, or a folder without a line range.');
    if (includeFileContents) {
      const name = path.basename(file) + (range ? `:${start}-${end}` : '');
      return textAttachment(name, await readTextAttachment(file, start, end));
    }
    return { kind: 'file', uri: pathToFileURL(file).href, start, end };
  }));
}

async function createBackend({ modelId, endpoint, enableBbMcp, workspaceState, followChatModel, pinEndpoint }) {
  const folders = vscode.workspace.workspaceFolders;
  if (vscode.env.remoteName || !folders?.length || folders.some(folder => folder.uri.scheme !== 'file' || folder.uri.authority)) {
    throw Error('Open a local workspace to start VS Code Local ACP.');
  }
  const folder = folders[0].uri;
  const workspaceUris = folders.map(folder => folder.uri.toString());
  const roots = await Promise.all(folders.map(folder => realpath(folder.uri.fsPath)));
  const [cwd, ...additionalDirectories] = roots;
  if (new Set(roots.map(root => root.toLowerCase())).size !== roots.length) {
    throw Error('Workspace folders must resolve to distinct directories.');
  }
  const root = runtimeRoot;
  const { createWorkspaceCatalog } = await import(pathToFileURL(path.join(root, 'dist/vscode-bridge/catalog.js')).href);
  const { liveResponseUpdates } = await import(pathToFileURL(path.join(root, 'dist/vscode-bridge/tool-updates.js')).href);
  const capabilities = followChatModel ? await vscode.commands.executeCommand(
    'workbench.action.chat.inspectChatModel', 'local-acp-follow-model') : undefined;
  if (followChatModel && capabilities?.modelSync !== true) throw Error('Update the editor patch to synchronize the chat model.');
  const embeddedContext = followChatModel ? capabilities.embeddedContext === true : await vscode.commands.executeCommand(
    'workbench.action.chat.inspectChatModel', 'local-acp-validate-model', modelId, endpoint, 'context-v2') === true;
  const multiRoot = followChatModel ? capabilities.multiRoot === true : await vscode.commands.executeCommand(
    'workbench.action.chat.inspectChatModel', 'local-acp-validate-model', modelId, endpoint, 'workspace-v2') === true;
  if (additionalDirectories.length && !multiRoot) {
    throw Error('This editor build does not support additional workspace directories.');
  }
  const command = (operation, id, turn, text, files, selectedModel = modelId, mode, selectedEndpoint = endpoint) => vscode.commands.executeCommand(
    'workbench.action.chat.inspectChatModel', 'local-acp-session',
    operation, folder.toString(), id, turn, text, selectedModel, selectedEndpoint, files, mode, workspaceUris);
  const pending = new Set();
  const preferenceKey = 'local-acp.session-options.v1';
  const sessionKey = id => createHash('sha256').update(id).digest('hex');
  let writingPreferences = Promise.resolve();
  let mcpBusy = false;
  let mcpOwner;
  async function currentModelOption(sessionId) {
    const state = await command('model-options', sessionId);
    if (!Array.isArray(state?.options)) return undefined;
    return {
      id: 'model', category: 'model', name: 'Model', type: 'select',
      currentValue: state.currentValue ?? 'vscode-local',
      options: state.currentValue ? state.options :
        [{ value: 'vscode-local', name: 'Select a local model' }, ...state.options],
    };
  }
  return {
    ...(followChatModel && { currentModelOption }),
    embeddedContext,
    additionalDirectories: multiRoot && additionalDirectories.length ? additionalDirectories : undefined,
    ...(enableBbMcp && {
      async registerMcp(servers, workspace) {
        if (workspace !== cwd || !vscode.workspace.isTrusted) {
          throw Error('BB MCP requires a matching trusted workspace.');
        }
        if (mcpBusy || mcpOwner || pending.size) throw Error('This VS Code window already has an active turn or BB MCP session.');
        const [server] = servers;
        if (servers.length !== 1 || server.name !== 'bb-bridge' || !path.isAbsolute(server.command ?? '') ||
            path.extname(server.command).toLowerCase() !== '.exe' || !Array.isArray(server.args) || !Array.isArray(server.env)) {
          throw Error('Expected the BB stdio bridge with an absolute executable path.');
        }
        mcpBusy = true;
        try {
          const executable = await realpath(server.command);
          if (!(await stat(executable)).isFile()) throw Error('The BB MCP executable is unavailable.');
          const approval = await vscode.window.showWarningMessage(
            'Allow this BB session to register its MCP tool bridge in this VS Code window?',
            { modal: true, detail: `Executable: ${executable}\nThe bridge receives connection settings from BB and remains registered while the ACP connection is open.` },
            'Allow BB tools');
          if (approval !== 'Allow BB tools' || !vscode.workspace.isTrusted) throw Error('BB MCP registration was declined.');
          const currentRoots = vscode.workspace.workspaceFolders?.map(folder => folder.uri.toString());
          if (JSON.stringify(currentRoots) !== JSON.stringify(workspaceUris)) throw Error('The VS Code workspace changed during approval.');
          const definition = new vscode.McpStdioServerDefinition(
            'Local ACP · BB tools', executable, [...server.args], Object.fromEntries(server.env.map(({ name, value }) => [name, value])));
          definition.cwd = folder;
          const registration = vscode.lm.registerMcpServerDefinitionProvider('bb-session-tools', {
            provideMcpServerDefinitions: () => [definition],
          });
          const release = () => {
            if (mcpOwner !== release) return;
            mcpOwner = undefined;
            registration.dispose();
          };
          mcpOwner = release;
          return release;
        } finally {
          mcpBusy = false;
        }
      },
    }),
    async configOptions(sessionId) {
      const options = followChatModel ? undefined : await vscode.commands.executeCommand(
        'workbench.action.chat.inspectChatModel', 'local-acp-validate-model', modelId, endpoint, 'list');
      if (!followChatModel && !Array.isArray(options)) return undefined;
      if (options && !options.some(option => option.value === modelId)) throw Error('The configured local model is unavailable.');
      const config = [
        ...(followChatModel && sessionId ? [await currentModelOption(sessionId)].filter(Boolean) : []),
        ...(options ? [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: modelId, options }] : []),
        { id: 'mode', category: 'mode', name: 'Mode', type: 'select', currentValue: 'agent', options: [
          { value: 'agent', name: 'Agent' }, { value: 'ask', name: 'Ask' }, { value: 'edit', name: 'Edit' },
        ] },
        ...(embeddedContext ? [{ id: 'file-attachments', name: 'File attachments', type: 'select', currentValue: 'link', options: [
          { value: 'link', name: 'Link to file' }, { value: 'contents', name: 'Include text contents' },
        ] }] : []),
      ];
      if (!sessionId || !workspaceState) return config;
      await writingPreferences;
      const saved = workspaceState.get(preferenceKey, {})[sessionKey(sessionId)];
      return config.map(option => {
        const value = followChatModel && option.id === 'model' ? undefined : saved?.[option.id];
        return option.options.some(item => item.value === value)
          ? { ...option, currentValue: value }
          : option;
      });
    },
    async saveConfigOption(sessionId, optionId, value) {
      if (followChatModel && optionId === 'model') {
        const { RequestError } = await import('@agentclientprotocol/sdk');
        if (value === 'vscode-local' || await command('set-model', sessionId, undefined, undefined, undefined, value) !== true) {
          throw RequestError.invalidParams(undefined, 'The linked VS Code chat could not switch to that local model.');
        }
        return;
      }
      if (!workspaceState) return;
      const write = writingPreferences.then(async () => {
        const key = sessionKey(sessionId);
        const saved = { ...workspaceState.get(preferenceKey, {}) };
        const next = { ...saved[key], [optionId]: value };
        delete saved[key];
        saved[key] = next;
        const entries = Object.entries(saved);
        await workspaceState.update(preferenceKey, Object.fromEntries(entries.slice(-512)));
      });
      writingPreferences = write.catch(() => {});
      await write;
    },
    async create(workspace) {
      if (workspace !== cwd) throw Error('Workspace does not match this VS Code window.');
      return command('create');
    },
    catalog: createWorkspaceCatalog(cwd, (id, offset, live) => vscode.commands.executeCommand(
      'workbench.action.chat.inspectChatModel', 'local-acp-catalog', folder.toString(), id, offset, live === true, workspaceUris),
    id => command('attach', id)),
    async prompt(sessionId, content, signal, publish, selection, releaseMcp, interaction) {
      const text = content.filter(part => part.type === 'text').map(part => part.text).join('\n\n');
      if (signal.aborted) return 'cancelled';
      if (mcpBusy || mcpOwner !== releaseMcp) {
        throw Error('Only the ACP session that registered BB tools can send a turn while they are available.');
      }
      if (pending.has(sessionId)) throw Error('A turn is already running in this VS Code session.');
      pending.add(sessionId);
      const turn = randomUUID();
      let complete = false;
      let forwarding = true;
      const previousText = new Map();
      const previousTools = new Map();
      const offered = new Set();
      async function forward(item) {
        let value;
        if (item.kind === 'permission' && interaction?.createElicitation) {
          // A permission request can be auto-approved by BB in full-access mode.
          const result = await interaction.createElicitation({
            sessionId, toolCallId: item.toolCallId, mode: 'form',
            message: item.title + '\n\n' + item.description,
            requestedSchema: { type: 'object', required: ['decision'], properties: {
              decision: { type: 'string', title: 'Tool approval', enum: ['allow', 'deny'],
                enumNames: ['Allow once', 'Deny'] },
            } },
          });
          if (result.action !== 'accept') return;
          value = result.content?.decision;
        } else if (item.kind === 'questions' && interaction?.createElicitation) {
          const properties = Object.fromEntries(item.fields.map(field => [field.key, {
            type: 'string',
            title: field.title,
            description: field.freeform && field.options
              ? [field.description, 'Suggested answers: ' + field.options.map(option => option.label).join(', ')].filter(Boolean).join('\n')
              : field.description,
            ...(field.options && !field.freeform && { enum: field.options.map(option => option.value),
              enumNames: field.options.map(option => option.label) }),
          }]));
          const result = await interaction.createElicitation({
            sessionId, mode: 'form', message: item.message || 'The model has questions.',
            requestedSchema: { type: 'object', properties,
              required: item.fields.filter(field => field.required).map(field => field.key) },
          });
          if (result.action !== 'accept' && result.action !== 'decline') return;
          value = result.action === 'accept' ? result.content : null;
        } else return;
        if (value !== undefined && forwarding && !signal.aborted && !complete) {
          await command('resolve-interaction', sessionId, turn, { id: item.id, value });
        }
      }
      try {
        let selectedModel = selection?.get('model');
        let selectedEndpoint = endpoint;
        if (followChatModel) {
          const selected = await command('selected-model', sessionId);
          if (!selected || typeof selected.modelId !== 'string' || typeof selected.endpoint !== 'string') {
            const { RequestError } = await import('@agentclientprotocol/sdk');
            throw RequestError.invalidParams(undefined, 'Select a local Custom Endpoint model in the linked VS Code chat.');
          }
          selectedModel = selected.modelId;
          selectedEndpoint = selected.endpoint;
          pinEndpoint(selectedEndpoint);
        }
        const files = await promptContext(content, roots, selection?.get('file-attachments') === 'contents');
        if (signal.aborted) return 'cancelled';
        const operation = files.some(item => item.kind !== 'file') ? 'submit-with-context' : files.length ? 'submit-with-files' : 'submit';
        if (operation === 'submit-with-context' && !embeddedContext) throw Error('This editor build does not support folder or text attachments.');
        const requestId = await command(operation, sessionId, turn, text, files,
          selectedModel, selection?.get('mode'), selectedEndpoint);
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
          for (const item of response.interactions ?? []) {
            if (signal.aborted || offered.has(item.id)) continue;
            offered.add(item.id);
            // VS Code keeps the original control if the ACP client cannot answer.
            void forward(item).catch(() => {});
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
        forwarding = false;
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
  const { relay, pipe, modelId, endpoint, followChatModel } = settings;
  settings.setPhase?.('CONFIG');
  if (!relay || !path.isAbsolute(relay) || !/^vscode-local-acp-[a-f0-9]{32}$/.test(pipe ?? '') ||
      (!followChatModel && (!modelId || !endpoint))) throw Error('Expected relay path, pipe name, and a model configuration.');
  if (!(await stat(relay)).isFile()) throw Error('Windows pipe relay is unavailable.');
  if (!vscode.workspace.isTrusted || vscode.env.remoteName) throw Error('Local ACP requires a trusted local workspace.');
  settings.setPhase?.('COPILOT');
  const copilot = vscode.extensions.getExtension('github.copilot-chat');
  if (!copilot) throw Error('Enable the built-in GitHub Copilot Chat extension in this profile first.');
  await copilot.activate();
  const pin = globalThis[Symbol.for('vscode-local-acp.redirect-guard.v2')];
  if (followChatModel ? typeof pin !== 'function' :
    (typeof pin !== 'function' && globalThis[Symbol.for('vscode-local-acp.redirect-guard.v1')] !== endpoint)) {
    throw Error('The pinned Local ACP endpoint requires the Copilot redirect patch.');
  }
  const permissions = vscode.workspace.getConfiguration('chat.tools');
  settings.setPhase?.('PERMISSIONS');
  if (permissions.get('global.autoApprove') || permissions.get('terminal.enableAutoApprove')) {
    throw Error('Disable global and terminal auto-approval in the Local ACP profile.');
  }
  settings.setPhase?.('BACKEND');
  const backend = await createBackend({ ...settings, pinEndpoint: pin });
  if (!followChatModel) {
    settings.setPhase?.('MODEL');
    const confirmed = await vscode.commands.executeCommand('workbench.action.chat.inspectChatModel',
      'local-acp-validate-model', modelId, endpoint);
    if (!confirmed) throw Error('The configured Custom Endpoint model is unavailable.');
    pin?.(endpoint);
  }
  settings.setPhase?.('LISTENER');
  const root = runtimeRoot;
  const { listenOnWindowsPipePool } = await import(pathToFileURL(path.join(root, 'dist/acp-agent/windows-listener.js')).href);
  return listenOnWindowsPipePool(backend, relay, pipe, settings.diagnostics);
}

function activate(context) {
  let listener;
  let starting = false;
  const output = vscode.window.createOutputChannel('VS Code Local ACP');
  const write = line => output.appendLine(line);
  context.subscriptions.push(output);
  const chatLinkHandler = {
    async handleUri(uri) {
      const id = /^\/chat\/([a-zA-Z0-9_-]{1,512})$/.exec(uri.path)?.[1];
      if (uri.authority !== 'local-acp.vscode-local-acp' || !id || uri.query || uri.fragment || vscode.env.remoteName) return;
      const folders = vscode.workspace.workspaceFolders;
      if (!folders?.length || folders.some(folder => folder.uri.scheme !== 'file' || folder.uri.authority)) {
        void vscode.window.showWarningMessage('Open the original local workspace before using this Local ACP chat link.');
        return;
      }
      const roots = folders.map(folder => folder.uri.toString());
      try {
        const opened = await vscode.commands.executeCommand(
          'workbench.action.chat.inspectChatModel', 'local-acp-session', 'attach',
          roots[0], `vscode-chat-session://local/${id}`, undefined, undefined, undefined, undefined,
          undefined, undefined, roots);
        if (opened === true) return;
      } catch {
        // A missing session or unsupported editor is reported without exposing the link.
      }
      void vscode.window.showWarningMessage('Local ACP could not open this chat. Check the editor build, profile and workspace.');
    },
  };
  context.subscriptions.push(vscode.window.registerUriHandler(chatLinkHandler));
  context.subscriptions.push(vscode.commands.registerCommand('vscode-local-acp.openChatLink', async () => {
    const value = await vscode.window.showInputBox({
      prompt: 'Paste a Local ACP chat link',
      validateInput: input => /^(?:vscode-insiders|vscode|code-oss):\/\/local-acp\.vscode-local-acp\/chat\/[a-zA-Z0-9_-]{1,512}$/.test(input.trim())
        ? undefined : 'Expected a Local ACP chat link.',
    });
    if (value) await chatLinkHandler.handleUri(vscode.Uri.parse(value.trim()));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('vscode-local-acp.showDiagnostics', () => output.show(true)));
  context.subscriptions.push(vscode.commands.registerCommand('vscode-local-acp.start', async (automatic = false) => {
    if (listener || starting) return;
    starting = true;
    let started;
    let phase = 'INITIALIZE';
    try {
      const root = runtimeRoot;
      const { beginDiagnostic } = await import(pathToFileURL(path.join(root, 'dist/acp-agent/diagnostics.js')).href);
      started = beginDiagnostic(write, 'vscode', 'bridge/start');
      const config = vscode.workspace.getConfiguration('localAcp');
      const fromUser = key => config.inspect(key)?.globalValue;
      const legacy = !!process.env.LOCAL_ACP_PIPE_NAME && context.extensionMode === vscode.ExtensionMode.Development;
      const { readBridgeSettings } = await import(pathToFileURL(path.join(root, 'dist/vscode-bridge/settings.js')).href);
      const settings = {
        workspaceState: context.workspaceState,
        ...await readBridgeSettings(fromUser, runtimeRoot, legacy ? process.env : undefined),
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
        'Expected relay path, pipe name, and a model configuration.': 'INVALID_BRIDGE_CONFIGURATION',
        'Windows pipe relay is unavailable.': 'RELAY_UNAVAILABLE',
        'The pinned Local ACP endpoint requires the Copilot redirect patch.': 'COPILOT_PATCH_UNAVAILABLE',
        'Disable global and terminal auto-approval in the Local ACP profile.': 'AUTO_APPROVAL_ENABLED',
        'The configured Custom Endpoint model is unavailable.': 'MODEL_UNAVAILABLE',
      };
      const errorCode = knownErrors[error?.message] || `BRIDGE_START_${phase}_FAILED`;
      started?.('error', undefined, errorCode);
      void vscode.window.showErrorMessage([
        'Enable Local ACP in user settings first.', 'Enable the built-in GitHub Copilot Chat extension in this profile first.',
        'Open BB and run Update-LocalACP.ps1 to configure the connection.',
      ].includes(error?.message) ? error.message :
        'Local ACP could not start. Check the workspace, model, relay, and auto-approval settings.');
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
