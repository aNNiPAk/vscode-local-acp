import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  AgentSideConnection, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type ContentBlock, type ListSessionsRequest, type ListSessionsResponse, type LoadSessionRequest, type McpServer,
  type AgentSideConnection as AcpConnection, type SessionConfigOption, type SessionConfigSelectOption, type SessionUpdate, type StopReason,
} from '@agentclientprotocol/sdk';
import { traceRequest, type DiagnosticSink } from './diagnostics.js';

/** A connection-bound editor backend owns its sessions and executes their turns. */
export interface EditorBackend {
  create(workspace: string): Promise<string>;
  embeddedContext?: boolean;
  additionalDirectories?: readonly string[];
  registerMcp?(servers: readonly McpServer[], workspace: string): Promise<() => void>;
  configOptions?(sessionId?: string): Promise<SelectOption[] | undefined>;
  currentModelOption?(sessionId: string): Promise<SelectOption | undefined>;
  saveConfigOption?(sessionId: string, optionId: string, value: string): Promise<void>;
  catalog?: {
    list(workspace: string, cursor?: string): Promise<ListSessionsResponse>;
    history?(workspace: string, sessionId: string, offset: number): Promise<Record<string, unknown> | undefined>;
    /** Validate workspace and identity before yielding any historical events. */
    open(workspace: string, sessionId: string, signal: AbortSignal):
      Promise<AsyncIterable<SessionUpdate> | undefined>;
  };
  prompt(sessionId: string, content: ContentBlock[], signal: AbortSignal,
    publish: (update: SessionUpdate) => Promise<void>, selection?: ReadonlyMap<string, string>,
    releaseMcp?: () => void, interaction?: Pick<AcpConnection, 'createElicitation'>): Promise<StopReason>;
}

type SelectOption = Extract<SessionConfigOption, { type: 'select' }> & { options: SessionConfigSelectOption[] };

async function canonicalWorkspace(cwd: string | null | undefined) {
  if (!cwd || !isAbsolute(cwd)) {
    throw RequestError.invalidParams(undefined, 'Expected absolute workspace path');
  }
  const workspace = await realpath(cwd).catch(() => undefined);
  const info = workspace && await stat(workspace).catch(() => undefined);
  if (!workspace || !info || !info.isDirectory()) {
    throw RequestError.invalidParams(undefined, 'Workspace directory unavailable');
  }
  return workspace;
}

function checkSessionResources(servers: readonly McpServer[]) {
  if (!servers.length) return undefined;
  const [bridge] = servers;
  // BB attaches its own dynamic-tool descriptor to ordinary threads. Local Harness owns its tools.
  if (servers.length === 1 && bridge.name === 'bb-bridge' && 'command' in bridge) {
    return { bbDynamicToolsImported: false };
  }
  throw RequestError.invalidParams(undefined, 'External MCP servers are unsupported');
}

export function serve(backend: EditorBackend, input: Readable, output: Writable,
  diagnostics?: { write: DiagnosticSink; debug?: boolean }) {
  const sessions = new Map<string, SelectOption[] | undefined>();
  const active = new Map<string, AbortController>();
  const savingConfig = new Set<string>();
  const mcpRegistrations = new Map<string, () => void>();
  const catalog = backend.catalog;
  const debugLog = diagnostics?.debug ? diagnostics.write : undefined;
  let initialized = false;
  let canAsk = false;
  let closed = false;
  function requireHandshake() {
    if (!initialized) throw RequestError.invalidRequest(undefined, 'Initialize first');
  }
  async function checkDirectories(directories: readonly string[] = []) {
    const expected = backend.additionalDirectories ?? [];
    if (directories.length !== expected.length) {
      throw RequestError.invalidParams(undefined, 'Additional directories must match the open VS Code workspace.');
    }
    const actual = await Promise.all(directories.map(canonicalWorkspace));
    const key = (directory: string) => process.platform === 'win32' ? directory.toLowerCase() : directory;
    if (actual.some((directory, index) => key(directory) !== key(expected[index]))) {
      throw RequestError.invalidParams(undefined, 'Additional directories must match the open VS Code workspace in order.');
    }
  }
  async function prepareMcp(servers: readonly McpServer[], workspace: string) {
    if (!servers.length || !backend.registerMcp) return { meta: checkSessionResources(servers), release: undefined };
    const release = await backend.registerMcp(servers, workspace);
    if (closed) {
      release();
      throw RequestError.requestCancelled();
    }
    return { meta: { bbDynamicToolsImported: true }, release };
  }
  const connection = new AgentSideConnection(client => ({
    initialize: params => traceRequest(diagnostics?.write, 'initialize', async () => {
      if (params.protocolVersion !== PROTOCOL_VERSION) {
        throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [PROTOCOL_VERSION]);
      }
      initialized = true;
      canAsk = !!params.clientCapabilities?.elicitation?.form;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          ...(catalog && { loadSession: true }),
          ...((catalog || backend.additionalDirectories) && {
            sessionCapabilities: {
              ...(catalog && { list: {} }),
              ...(backend.additionalDirectories && { additionalDirectories: {} }),
            },
          }),
          ...(backend.embeddedContext && { promptCapabilities: { embeddedContext: true } }),
        },
        authMethods: [],
      };
    }),
    async authenticate() { throw RequestError.methodNotFound('authenticate'); },
    extMethod: (method, params) => traceRequest(debugLog, 'history', async () => {
      requireHandshake();
      if (method !== '_vscode_local_acp/history' || !catalog?.history) throw RequestError.methodNotFound(method);
      const { cwd, sessionId, offset } = params;
      if (typeof cwd !== 'string' || typeof sessionId !== 'string' || !sessionId ||
          typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        throw RequestError.invalidParams();
      }
      const page = await catalog.history(await canonicalWorkspace(cwd), sessionId, offset);
      if (!page) throw RequestError.resourceNotFound();
      return page;
    }),
    newSession: ({ cwd, mcpServers, additionalDirectories }) => traceRequest(diagnostics?.write, 'session/new', async () => {
      requireHandshake();
      await checkDirectories(additionalDirectories ?? undefined);
      const workspace = await canonicalWorkspace(cwd);
      const { meta, release } = await prepareMcp(mcpServers, workspace);
      try {
        const sessionId = await backend.create(workspace);
        const configOptions = await backend.configOptions?.(sessionId);
        if (closed) throw RequestError.requestCancelled();
        if (!sessionId || sessions.has(sessionId) || active.has(sessionId)) {
          throw RequestError.internalError(undefined, 'Invalid new session identity');
        }
        sessions.set(sessionId, configOptions);
        if (release) mcpRegistrations.set(sessionId, release);
        return { sessionId, configOptions, ...(meta && { _meta: meta }) };
      } catch (error) {
        release?.();
        throw error;
      }
    }, undefined, result => ({ sessionId: result.sessionId })),
    ...(catalog && {
      listSessions: ({ cwd, cursor }: ListSessionsRequest) => traceRequest(debugLog, 'session/list', async () => {
        requireHandshake();
        const workspace = await canonicalWorkspace(cwd);
        const page = await catalog.list(workspace, cursor ?? undefined);
        if (page.sessions.some(session => session.cwd !== workspace)) {
          throw RequestError.internalError(undefined, 'Catalog returned a different workspace');
        }
        const directories = backend.additionalDirectories;
        return directories?.length
          ? { ...page, sessions: page.sessions.map(session => ({ ...session, additionalDirectories: [...directories] })) }
          : page;
      }),
      loadSession: ({ cwd, sessionId, mcpServers, additionalDirectories }: LoadSessionRequest) => traceRequest(diagnostics?.write, 'session/load', async () => {
        requireHandshake();
        await checkDirectories(additionalDirectories ?? undefined);
        if (!sessionId || active.has(sessionId) || sessions.has(sessionId)) {
          throw RequestError.invalidRequest(undefined, 'Session is already open or loading, or its ID is empty');
        }
        const controller = new AbortController();
        active.set(sessionId, controller);
        let release: (() => void) | undefined;
        try {
          const workspace = await canonicalWorkspace(cwd);
          const mcp = await prepareMcp(mcpServers, workspace);
          release = mcp.release;
          if (controller.signal.aborted) throw RequestError.requestCancelled();
          const history = await catalog.open(workspace, sessionId, controller.signal);
          if (!history) throw RequestError.resourceNotFound();
          const configOptions = await backend.configOptions?.(sessionId);
          for await (const update of history) {
            if (controller.signal.aborted) throw RequestError.requestCancelled();
            await client.sessionUpdate({ sessionId, update });
          }
          if (controller.signal.aborted) throw RequestError.requestCancelled();
          sessions.set(sessionId, configOptions);
          if (release) mcpRegistrations.set(sessionId, release);
          return { configOptions, ...(mcp.meta && { _meta: mcp.meta }) };
        } finally {
          if (!sessions.has(sessionId)) release?.();
          active.delete(sessionId);
        }
      }, undefined, () => ({ sessionId })),
    }),
    async setSessionConfigOption({ sessionId, configId, value }) {
      requireHandshake();
      if (!sessions.has(sessionId)) throw RequestError.resourceNotFound();
      if (active.has(sessionId)) throw RequestError.invalidRequest(undefined, 'Turn in progress');
      if (savingConfig.has(sessionId)) throw RequestError.invalidRequest(undefined, 'Session settings are being saved');
      const configOptions = sessions.get(sessionId);
      const option = configOptions?.find(item => item.id === configId);
      // Older BB agent registrations use this placeholder for the native model.
      if (configOptions && option?.id === 'model' && value === 'vscode-local' &&
          (backend.currentModelOption || !option.options.some(item => item.value === value))) {
        return { configOptions };
      }
      if (!configOptions || !option || !option.options.some(item => item.value === value)) {
        throw RequestError.invalidParams(undefined, 'Unknown session setting or value');
      }
      if (typeof value !== 'string') throw RequestError.invalidParams();
      const next = configOptions.map(item => item === option ? { ...item, currentValue: value } : item);
      savingConfig.add(sessionId);
      try {
        await backend.saveConfigOption?.(sessionId, configId, value);
        sessions.set(sessionId, next);
        return { configOptions: next };
      } finally {
        savingConfig.delete(sessionId);
      }
    },
    prompt: ({ sessionId, prompt }) => traceRequest(diagnostics?.write, 'session/prompt', async () => {
      requireHandshake();
      if (!sessions.has(sessionId)) throw RequestError.resourceNotFound();
      if (active.has(sessionId)) throw RequestError.invalidRequest(undefined, 'Turn in progress');
      if (savingConfig.has(sessionId)) throw RequestError.invalidRequest(undefined, 'Session settings are being saved');
      if (!prompt.some(part => part.type === 'text' && part.text.trim()) ||
          prompt.some(part => part.type !== 'text' && part.type !== 'resource_link' &&
            !(backend.embeddedContext && part.type === 'resource' && 'text' in part.resource))) {
        throw RequestError.invalidParams(undefined, 'Expected text with supported workspace links or embedded text');
      }
      const controller = new AbortController();
      active.set(sessionId, controller);
      try {
        const stopReason = await backend.prompt(sessionId, prompt, controller.signal,
          update => client.sessionUpdate({ sessionId, update }),
          new Map(sessions.get(sessionId)?.map(option => [option.id, option.currentValue])),
          mcpRegistrations.get(sessionId), canAsk ? {
            createElicitation: request => client.createElicitation(request),
          } : undefined);
        return { stopReason };
      } finally {
        active.delete(sessionId);
      }
    }, sessions.has(sessionId) ? sessionId : undefined, result => ({ cancelled: result.stopReason === 'cancelled' })),
    async cancel({ sessionId }) { active.get(sessionId)?.abort(); },
  }), ndJsonStream(Writable.toWeb(output), Readable.toWeb(input)));
  let refreshing = false;
  const timer = backend.currentModelOption && setInterval(async () => {
    if (closed || refreshing) return;
    refreshing = true;
    try {
      for (const [sessionId, snapshot] of sessions) {
        if (!snapshot || savingConfig.has(sessionId)) continue;
        try {
          const model = await backend.currentModelOption?.(sessionId);
          if (!model || closed || savingConfig.has(sessionId) || sessions.get(sessionId) !== snapshot) continue;
          const previous = snapshot.find(option => option.id === model.id);
          if (JSON.stringify(previous) === JSON.stringify(model)) continue;
          const configOptions = [model, ...snapshot.filter(option => option.id !== model.id)];
          sessions.set(sessionId, configOptions);
          await connection.sessionUpdate({ sessionId, update: { sessionUpdate: 'config_option_update', configOptions } });
        } catch { /* The editor may be closing the chat or the connection. */ }
      }
    } finally { refreshing = false; }
  }, 1000).unref();
  void connection.closed.then(() => {
    closed = true;
    if (timer) clearInterval(timer);
    for (const turn of active.values()) turn.abort();
    for (const release of mcpRegistrations.values()) release();
    mcpRegistrations.clear();
  });
  return connection;
}
