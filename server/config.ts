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
  codexBin: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const support = path.join(os.homedir(), 'Library', 'Application Support');
  const explicit = overrides.dataDir ?? process.env.AL_DATA_DIR;
  const dataDir = explicit ?? path.join(support, 'AssemblyLine');
  // One-time move of the default data folder from before the rename (only when no folder was chosen explicitly).
  const legacyDir = path.join(support, 'FoundersOffice');
  if (!explicit && !fs.existsSync(dataDir) && fs.existsSync(legacyDir)) fs.renameSync(legacyDir, dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return {
    dataDir,
    host: '127.0.0.1',
    port: overrides.port ?? Number(process.env.AL_PORT ?? 4317),
    oauthPort: overrides.oauthPort ?? Number(process.env.AL_OAUTH_PORT ?? 1455),
    claudeBin: overrides.claudeBin ?? process.env.AL_CLAUDE_BIN ?? 'claude',
    codexBin: overrides.codexBin ?? process.env.AL_CODEX_BIN ?? 'codex',
  };
}
