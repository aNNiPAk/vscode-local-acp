import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { serve, type EditorBackend } from './server.js';

/** The Windows relay gives an editor extension host a single authenticated ACP connection. */
export function listenOnWindowsPipe(backend: EditorBackend, relayPath: string, pipeName: string,
  diagnostics?: Parameters<typeof serve>[3], onConnected?: () => void) {
  const relay = spawn(relayPath, ['listen', pipeName], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const stderr = createInterface({ input: relay.stderr });
  stderr.on('line', line => {
    if (line === 'LOCAL_ACP_CONNECTED') onConnected?.();
    else process.stderr.write(line + '\n');
  });
  const connection = serve(backend, relay.stdout, relay.stdin, diagnostics);
  const exited = new Promise<number | null>((resolve, reject) => {
    relay.once('error', reject);
    relay.once('exit', resolve);
  });
  return {
    connection,
    exited,
    dispose() {
      if (relay.exitCode === null && relay.signalCode === null) relay.kill();
    },
  };
}

/** Keep accepting pipes available as connections are established. */
export function listenOnWindowsPipePool(backend: EditorBackend, relayPath: string, pipeName: string,
  diagnostics?: Parameters<typeof serve>[3]) {
  const listeners = new Set<ReturnType<typeof listenOnWindowsPipe>>();
  let closed = false;
  let resolveExit: (code: number) => void;
  let rejectExit: (error: unknown) => void;
  const exited = new Promise<number>((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });
  function dispose() {
    closed = true;
    for (const listener of listeners) listener.dispose();
    if (!listeners.size) resolveExit(0);
  }
  function accept() {
    if (closed) return;
    let connected = false;
    const listener = listenOnWindowsPipe(backend, relayPath, pipeName, diagnostics, () => {
      if (connected || closed) return;
      connected = true;
      accept();
    });
    listeners.add(listener);
    void listener.exited.then(code => {
      listeners.delete(listener);
      if (!closed && code !== 0) {
        closed = true;
        for (const other of listeners) other.dispose();
        resolveExit(code || 1);
      } else if (!closed && !connected) {
        // Older relay builds do not report connection establishment.
        accept();
      } else if (closed && !listeners.size) {
        resolveExit(0);
      }
    }, error => {
      listeners.delete(listener);
      closed = true;
      for (const other of listeners) other.dispose();
      rejectExit(error);
    });
  }
  accept();
  accept();
  return { exited, dispose };
}
