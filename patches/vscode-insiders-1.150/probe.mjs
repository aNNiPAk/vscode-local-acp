import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const workbenchPath = 'out/vs/workbench/workbench.desktop.main.js';
export const copilotPath = 'extensions/copilot/dist/extension.js';
const builds = {
  '8d578c35358882e1372cc5bd96e1c3e4fdc28525': {
    copilotVersion: '0.78.2026120701', inspectLabel: 11967,
    environment: 'zn', target: 'px', models: 'ir', response: 'ZJo', timing: 'Tzi', trust: 'Ir',
    responseAnchor: 'var ZJo=class extends x2i{constructor(e){super(lp(e).map',
    uriAnchor: 'Mwe=class extends M{constructor()',
  },
  'be5531a90f90f4b542c62017a78e08091a72a3e3': {
    copilotVersion: '0.78.2026120801', inspectLabel: 11970,
    environment: 'Kn', target: 'hx', models: 'or', response: 'dZo', timing: 'Uzi', trust: 'wr',
    responseAnchor: 'dZo=class extends F2i{constructor(e){super(dp(e).map',
    uriAnchor: 'M=class s{static isUri(o){return o instanceof s',
  },
};
export const copilotAnchor = 'async _fetch(e,n,r,o,a,s,c,l){let u=await this._fetchImpl(e,{method:n,headers:r,body:o,signal:a},!!l.cache);';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function uniqueIndex(bytes, anchor) {
  const index = bytes.indexOf(anchor);
  if (index < 0 || bytes.indexOf(anchor, index + Buffer.byteLength(anchor)) >= 0) {
    throw Error('Expected a unique 1.150 anchor: ' + anchor);
  }
  return index;
}

export function inspectMetadata(root) {
  const app = realpathSync(root);
  const product = JSON.parse(readFileSync(join(app, 'product.json'), 'utf8'));
  const editor = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
  const extension = JSON.parse(readFileSync(join(app, 'extensions/copilot/package.json'), 'utf8'));
  const build = Object.hasOwn(builds, product.commit) ? builds[product.commit] : undefined;
  if (!build || editor.version !== '1.150.0-insider' ||
      extension.publisher !== 'GitHub' || extension.name !== 'copilot-chat' ||
      extension.version !== build.copilotVersion) {
    throw Error('Expected a supported Insiders 1.150 commit and its matching bundled GitHub Copilot Chat.');
  }
  return { app, commit: product.commit, version: editor.version, copilotVersion: extension.version };
}

export function inspectBundles(root, originals) {
  const metadata = inspectMetadata(root);
  const build = builds[metadata.commit];
  const workbenchAnchor = `static{this.ID="workbench.action.chat.inspectChatModel"}constructor(){super({id:s.ID,title:H(${build.inspectLabel},"Inspect Chat Model"),icon:P.inspect,category:gt.Developer,f1:!0,precondition:se.enabled})}async run(o,...e){`;
  const [workbench, copilot] = originals ?? [readFileSync(join(metadata.app, workbenchPath)),
    readFileSync(join(metadata.app, copilotPath))];
  const dependencies = [
    `${build.environment}=be("environmentService")`, '$e=be("contextService")', 'li=be("IChatService")',
    `${build.trust}=be("workspaceTrustManagementService")`,
    `Pt=be("chatWidgetService"),${build.target}=Symbol("ChatViewPaneTarget")`,
    'z=be("configurationService")', `${build.models}=be("ILanguageModelsService")`, 'ul=be("agentSessions")',
    build.responseAnchor,
    `function ${build.timing}(s){return $i(s,{created:!0})?s:`,
    'a.None=Object.freeze({isCancellationRequested:!1,onCancellationRequested:q.None})',
    'var L=class s{constructor(){this._toDispose=new Set;this._isDisposed=!1;',
    build.uriAnchor, 'startNewLocalSession(e,t){this.trace("startNewLocalSession")',
    'async getLocalSessionHistory(){let e=await this.getLiveSessionItems()',
    'getRequests(){return this._requests}',
    'WaitingForAuthentication=6]="WaitingForAuthentication"',
  ];
  for (const source of [workbench, copilot]) {
    if (source.includes('vscode-local-acp.1.150')) throw Error('This bundle already contains the 1.150 patch.');
  }
  for (const anchor of dependencies) uniqueIndex(workbench, anchor);
  for (const method of ['acquireOrLoadSession', 'cancelCurrentRequestForSession', 'getWidgetBySessionResource',
    'selectLanguageModels', 'lookupLanguageModel', 'getLanguageModelGroups', 'sendRequest', 'openSession']) {
    if (!workbench.includes(method + '(')) throw Error('Missing 1.150 method: ' + method);
  }
  const workbenchOffset = uniqueIndex(workbench, workbenchAnchor);
  const copilotOffset = uniqueIndex(copilot, copilotAnchor);
  const result = { ...metadata, workbench: { bytes: workbench.length, sha256: sha256(workbench) },
    copilot: { bytes: copilot.length, sha256: sha256(copilot) } };
  return { result, build, workbench, copilot, workbenchAnchor, workbenchOffset, copilotOffset };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { result } = inspectBundles(process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
}
