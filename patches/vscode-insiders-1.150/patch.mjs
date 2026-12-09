import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { copilotAnchor, copilotPath, inspectBundles, inspectMetadata, sha256, workbenchPath } from './probe.mjs';

const [mode, root, stateRoot = join(homedir(), '.bb', 'state', 'vscode-local-acp', '1.150')] = process.argv.slice(2);
if (!root || !['apply', 'check', 'restore'].includes(mode)) throw Error('Usage: patch.mjs apply|check|restore <resources/app> [backup root]');
const { app } = inspectMetadata(root);
const backup = join(stateRoot, sha256(app.toLowerCase()).slice(0, 16));
const manifestPath = join(backup, 'manifest.json');
const files = [workbenchPath, copilotPath];

function patchWorkbench(before, offset, workbenchAnchor, build) {
  const source = readFileSync(new URL('../vscode-copilot/observe-local-session.patch', import.meta.url), 'utf8')
    .split(/\r?\n/);
  const begin = source.findIndex(line => line.startsWith('+function localACPResultText'));
  const dispatcher = source.findIndex(line => line.startsWith('+\toverride async run('));
  if (begin < 0 || dispatcher <= begin) throw Error('Could not locate the shared Local ACP workbench implementation.');
  const helpers = source.slice(begin, dispatcher).filter(line => line.startsWith('+')).map(line => line.slice(1));
  const branches = source.slice(dispatcher + 1).filter(line => line.startsWith('+')).map(line => line.slice(1))
    .join('\n').replace('args[2] === undefined', 'args[2] == null')
    .replace('args[1], args[2], args[3], args[4]', 'args[1], args[2] ?? undefined, args[3], args[4]');
  const code = `
if (typeof e[0] === 'string' && e[0].startsWith('local-acp-')) {
  /* vscode-local-acp.1.150 */
  const IWorkbenchEnvironmentService = ${build.environment}, IWorkspaceContextService = $e, IChatService = li;
  const IChatWidgetService = Pt, IConfigurationService = z, ILanguageModelsService = ${build.models}, IAgentSessionsService = ul;
  const localAcpAllowed = o.get(IWorkbenchEnvironmentService).isExtensionDevelopment ||
    (o.get(IConfigurationService).inspect('localAcp.enabled').userLocalValue === true &&
      o.get(${build.trust}).isWorkspaceTrusted());
  if (e[0] === 'local-acp-follow-model') {
    return localAcpAllowed && !o.get(IWorkbenchEnvironmentService).remoteAuthority
      ? { version: 1, embeddedContext: false, multiRoot: false, modelSync: true } : undefined;
  }
  const ChatViewPaneTarget = ${build.target}, URI = M, Response = ${build.response}, DisposableStore = L, CancellationToken = fe;
  const convertLegacyChatSessionTiming = ${build.timing};
  const ChatAgentLocation = { Chat: 'panel' }, ChatModeKind = { Agent: 'agent' }, ChatPermissionLevel = { Default: 'default' };
  const ToolConfirmKind = { Denied: 0, Skipped: 5 };
  const IChatToolInvocation = { StateKind: {
    Streaming: 0, WaitingForConfirmation: 1, Executing: 2, WaitingForPostApproval: 3,
    Completed: 4, Cancelled: 5, WaitingForAuthentication: 6,
  } };
  ${helpers.join('\n').replaceAll('environment.isExtensionDevelopment', 'localAcpAllowed')}
  const accessor = o, args = e;
  ${branches}
  return undefined;
}
`;
  // Transpile only the injected snippet. The stock bundle remains byte-for-byte intact around it.
  const wrapped = ts.transpileModule(`async function localAcpSnippet(o, e) {${code}}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }, reportDiagnostics: true,
  });
  if (wrapped.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)) {
    throw Error('The shared workbench patch failed syntax validation.');
  }
  const text = wrapped.outputText;
  const insertAt = offset + Buffer.byteLength(workbenchAnchor);
  return Buffer.concat([before.subarray(0, insertAt), Buffer.from(text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'))),
    before.subarray(insertAt)]);
}

function patchCopilot(before, offset) {
  const replacement = `static {
    /* vscode-local-acp.1.150 */
    const endpoints = new Set([process.env.LOCAL_ACP_ENDPOINT].filter(Boolean));
    Object.defineProperty(globalThis, Symbol.for('vscode-local-acp.redirect-guard.v2'), {
      value: value => { endpoints.add(value); }
    });
    Object.defineProperty(globalThis, Symbol.for('vscode-local-acp.redirect-check.v2'), {
      value: value => endpoints.has(value)
    });
    Object.defineProperty(globalThis, Symbol.for('vscode-local-acp.redirect-guard.v1'), {
      value: process.env.LOCAL_ACP_ENDPOINT
    });
  }
  async _fetch(e,n,r,o,a,s,c,l){let u=await this._fetchImpl(e,{method:n,headers:r,body:o,signal:a,
    ...(globalThis[Symbol.for('vscode-local-acp.redirect-check.v2')](e) ? {redirect:'error'} : {})},!!l.cache);`;
  return Buffer.concat([before.subarray(0, offset), Buffer.from(replacement),
    before.subarray(offset + Buffer.byteLength(copilotAnchor))]);
}

function installBytes(target, bytes) {
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, bytes, { flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function swap(current, next) {
  const changed = [];
  try {
    for (const [index, relative] of files.entries()) {
      if (current[index].equals(next[index])) continue;
      installBytes(join(app, relative), next[index]);
      changed.push(index);
    }
  } catch (error) {
    for (const index of changed.reverse()) installBytes(join(app, files[index]), current[index]);
    throw error;
  }
}

mkdirSync(backup, { recursive: true });
const lock = join(backup, 'patch.lock');
const lockFile = openSync(lock, 'wx');
try {
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.app !== app) throw Error('The backup belongs to a different app directory.');
    const originals = files.map((_, index) => readFileSync(join(backup, index + '.original.js')));
    const current = files.map(relative => readFileSync(join(app, relative)));
    if (!originals.every((bytes, index) => sha256(bytes) === manifest.original[index]) ||
        !current.every((bytes, index) => [manifest.original[index], manifest.patched[index]].includes(sha256(bytes)))) {
      throw Error('Backup or installed files differ from the SHA-256 manifest.');
    }
    if (mode === 'restore') {
      swap(current, originals);
      console.log(JSON.stringify({ status: 'restored', backup }));
    } else if (mode === 'apply' && current.every((bytes, index) => sha256(bytes) === manifest.patched[index])) {
      applyPatch(false, originals, current);
    } else if (current.every((bytes, index) => sha256(bytes) === manifest.patched[index])) {
      console.log(JSON.stringify({ status: 'patched', backup }));
    } else if (mode === 'check' && current.every((bytes, index) => sha256(bytes) === manifest.original[index])) {
      console.log(JSON.stringify({ status: 'stock', backup }));
    } else if (mode === 'apply' && current.every((bytes, index) => sha256(bytes) === manifest.original[index])) {
      applyPatch(false);
    } else {
      throw Error('Files are in a mixed state. Restore both originals before applying.');
    }
  } else if (mode === 'restore') {
    throw Error('No matching backup manifest.');
  } else if (mode === 'check') {
    console.log(JSON.stringify(inspectBundles(app).result));
  } else {
    applyPatch(true);
  }
} finally {
  closeSync(lockFile);
  rmSync(lock);
}

function applyPatch(saveBackup, savedOriginals, current) {
  const { workbench, copilot, workbenchAnchor, workbenchOffset, copilotOffset, build } = inspectBundles(app, savedOriginals);
  const originals = [workbench, copilot];
  const next = [patchWorkbench(workbench, workbenchOffset, workbenchAnchor, build), patchCopilot(copilot, copilotOffset)];
  const manifest = { app, original: originals.map(sha256), patched: next.map(sha256) };
  if (saveBackup) {
    for (const [index, bytes] of originals.entries()) {
      const backupFile = join(backup, index + '.original.js');
      if (!existsSync(backupFile)) writeFileSync(backupFile, bytes, { flag: 'wx' });
      else if (!readFileSync(backupFile).equals(bytes)) throw Error('An incomplete backup does not match the stock bundle.');
    }
  }
  const previous = current ?? originals;
  if (!current) {
    installBytes(manifestPath, JSON.stringify(manifest, null, 2));
    swap(previous, next);
    console.log(JSON.stringify({ status: 'patched', backup, ...manifest }));
    return;
  }
  if (previous.every((bytes, index) => bytes.equals(next[index]))) {
    console.log(JSON.stringify({ status: 'patched', backup }));
    return;
  }
  swap(previous, next);
  try {
    installBytes(manifestPath, JSON.stringify(manifest, null, 2));
  } catch (error) {
    swap(next, previous);
    throw error;
  }
  console.log(JSON.stringify({ status: 'patched', backup, ...manifest }));
}
