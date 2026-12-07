import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { RequestError } from '@agentclientprotocol/sdk';

export type DiagnosticSink = (line: string) => void;

export function beginDiagnostic(sink: DiagnosticSink | undefined, component: 'acp' | 'transport' | 'vscode',
  operation: string) {
  const started = performance.now();
  const requestId = sink && randomUUID();
  return (status: 'ok' | 'cancelled' | 'error', sessionId?: string, errorCode?: string | number) => {
    if (!sink) return;
    // Retain a validated native ID and categorical codes. Do not copy content or exception text.
    const nativeSession = sessionId && /^vscode-chat-session:\/\/local\/[A-Za-z0-9_-]{1,256}$/.test(sessionId);
    try {
      sink(JSON.stringify({
        timestamp: new Date().toISOString(), component, operation, requestId,
        sessionId: nativeSession ? sessionId : undefined,
        latencyMs: Math.round(performance.now() - started), status, errorCode,
      }));
    } catch {
      // A closed diagnostics channel must not break an ACP request.
    }
  };
}

export async function traceRequest<T>(sink: DiagnosticSink | undefined, operation: string,
  run: () => Promise<T>, sessionId?: string,
  completed?: (value: T) => { sessionId?: string; cancelled?: boolean }) {
  if (!sink) return run();
  const finish = beginDiagnostic(sink, 'acp', operation);
  try {
    const value = await run();
    const result = completed?.(value);
    finish(result?.cancelled ? 'cancelled' : 'ok', result?.sessionId ?? sessionId);
    return value;
  } catch (cause) {
    const code = cause instanceof RequestError ? cause.code : 'BACKEND_ERROR';
    finish(code === RequestError.requestCancelled().code ? 'cancelled' : 'error', sessionId, code);
    throw cause;
  }
}
