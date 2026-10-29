import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export interface AppConfig {
  dataDir: string;
  host: '127.0.0.1';
  port: number;
  /** Loopback port for the ChatGPT OAuth redirect (SIWC requires 127.0.0.1). */
  oauthPort: number;
  claudeBin: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = overrides.dataDir
    ?? process.env.FO_DATA_DIR
    ?? path.join(os.homedir(), 'Library', 'Application Support', 'FoundersOffice');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return {
    dataDir,
    host: '127.0.0.1',
    port: overrides.port ?? Number(process.env.FO_PORT ?? 4317),
    oauthPort: overrides.oauthPort ?? Number(process.env.FO_OAUTH_PORT ?? 1455),
    claudeBin: overrides.claudeBin ?? process.env.FO_CLAUDE_BIN ?? 'claude',
  };
}
