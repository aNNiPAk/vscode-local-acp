import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { beginDiagnostic } from './diagnostics.js';

const [relayPath, pipeName, ...extra] = process.argv.slice(2);
const debug = extra.length === 1 && extra[0] === '--debug';
const finish = beginDiagnostic(debug ? line => process.stderr.write(line + '\n') : undefined, 'transport', 'relay');
if (process.platform === 'win32' && relayPath === '--list-models' && !pipeName && !extra.length) {
  process.stdout.write('vscode-local - Model configured in VS Code\n');
} else if (process.platform !== 'win32' || !relayPath || !isAbsolute(relayPath) ||
    !pipeName || !/^vscode-local-acp-[a-f0-9]{32}$/.test(pipeName) || (extra.length && !debug)) {
  finish('error', undefined, 'INVALID_ARGUMENTS');
  process.stderr.write('Expected Windows, an absolute WindowsPipe.exe path, and a valid pipe name.\n');
  process.exitCode = 2;
} else {
  const relay = spawn(relayPath, ['connect', pipeName], { stdio: 'inherit', windowsHide: true });
  relay.on('error', () => {
    finish('error', undefined, 'RELAY_SPAWN_FAILED');
    process.stderr.write('Could not start the Windows named pipe client.\n');
    process.exitCode = 1;
  });
  relay.on('exit', (code) => {
    finish(code === 0 ? 'ok' : 'error', undefined, code === 0 ? undefined : (code ?? 'RELAY_INTERRUPTED'));
    process.exitCode = code ?? 1;
  });
}
