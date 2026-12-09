import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

type UserSetting = (key: string) => unknown;

export async function readBridgeSettings(readUser: UserSetting, runtimeRoot: string, legacy: NodeJS.ProcessEnv | undefined) {
  if (legacy) {
    return {
      relay: legacy.LOCAL_ACP_RELAY,
      pipe: legacy.LOCAL_ACP_PIPE_NAME,
      modelId: legacy.LOCAL_ACP_MODEL_ID,
      endpoint: legacy.LOCAL_ACP_ENDPOINT,
      enableBbMcp: legacy.LOCAL_ACP_ENABLE_BB_MCP === '1',
      followChatModel: false,
    };
  }
  if (readUser('enabled') !== true) throw Error('Enable Local ACP in user settings first.');
  const text = (key: string) => {
    const value = readUser(key);
    return typeof value === 'string' ? value.trim() : '';
  };
  const missingConnection = 'Open BB and run Update-LocalACP.ps1 to configure the connection.';
  const connection = process.env.LOCALAPPDATA && await readFile(
    join(process.env.LOCALAPPDATA, 'LocalACP', 'connection.json'), 'utf8',
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!connection) throw Error(missingConnection);
  const { pipeName } = JSON.parse(connection);
  if (typeof pipeName !== 'string' || !/^vscode-local-acp-[a-f0-9]{32}$/.test(pipeName)) throw Error(missingConnection);
  return {
    relay: text('relayPath') || join(runtimeRoot, 'packages/windows-pipe/publish/WindowsPipe.exe'),
    pipe: pipeName,
    modelId: text('modelId'),
    endpoint: text('endpoint'),
    enableBbMcp: readUser('enableBbMcp') === true,
    followChatModel: readUser('followChatModel') !== false,
  };
}
