import { join } from 'node:path';

type UserSetting = (key: string) => unknown;

export function readBridgeSettings(readUser: UserSetting, runtimeRoot: string, legacy: NodeJS.ProcessEnv | undefined) {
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
  return {
    relay: text('relayPath') || join(runtimeRoot, 'packages/windows-pipe/publish/WindowsPipe.exe'),
    pipe: text('pipeName'),
    modelId: text('modelId'),
    endpoint: text('endpoint'),
    enableBbMcp: readUser('enableBbMcp') === true,
    followChatModel: readUser('followChatModel') !== false,
  };
}
