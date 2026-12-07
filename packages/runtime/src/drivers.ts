import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelFamily, ProviderKind, ProviderStatus, RuntimeTier } from '#shared';

/**
 * A managed CLI driver. `defaultModel` and `models` are what the UI offers; the agent itself decides what it runs:
 * the runtime asks for the chosen model over ACP (`session/set_config_option`) and reports the model the agent says is
 * active. The pi-ai lists name only ids in pi-ai's own catalog (a test proves it), so a choice is never silently swapped.
 */
export interface AcpDriverSpec {
  id: Extract<ProviderKind, 'claude-acp' | 'codex-acp' | 'antigravity-acp' | 'opencode-acp'>;
  label: string;
  family: ModelFamily;
  defaultModel: string;
  models: string[];
  resolveCommand: () => Promise<{ bin: string; args: string[]; reason?: string } | null>;
}

function which(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(process.platform === 'win32' ? 'where' : 'which', [bin], { timeout: 3000 }, (err, stdout) => {
      if (err) return resolve(null);
      const line = String(stdout ?? '').trim().split('\n')[0]?.trim();
      resolve(line || null);
    });
  });
}

/**
 * Locate Antigravity / Gemini ACP binary following T3 Code's discovery conventions:
 *  1. Explicit AL_ANTIGRAVITY_BIN env override
 *  2. `antigravity-acp`, `agy_acp_server`, or `agy` on PATH
 *  3. T3 Code's managed antigravity-acp installation under ~/.t3/userdata/providers/antigravity
 *  4. Fallback to `gemini --experimental-acp` if Gemini CLI is installed
 */
async function resolveAntigravityAcp(): Promise<{ bin: string; args: string[]; reason?: string } | null> {
  const override = process.env.AL_ANTIGRAVITY_BIN?.trim();
  if (override && fs.existsSync(override)) {
    return { bin: override, args: [] };
  }

  for (const candidate of ['antigravity-acp', 'agy_acp_server']) {
    const found = await which(candidate);
    if (found) return { bin: found, args: [] };
  }

  const agy = await which('agy');
  if (agy) return { bin: agy, args: ['acp'] };

  // Check T3 Code managed Antigravity runtime if present on this machine
  const t3Base = path.join(os.homedir(), '.t3', 'userdata', 'providers', 'antigravity');
  if (fs.existsSync(t3Base)) {
    try {
      for (const entry of fs.readdirSync(t3Base)) {
        const binDir = path.join(t3Base, entry, 'antigravity-acp');
        for (const name of ['antigravity-acp', 'agy_acp_server', 'bin/antigravity-acp']) {
          const full = path.join(binDir, name);
          if (fs.existsSync(full)) return { bin: full, args: [] };
        }
      }
    } catch {
      // ignore permission/read errors
    }
  }

  const gemini = await which('gemini');
  if (gemini) return { bin: gemini, args: ['--experimental-acp'] };

  return null;
}

export const ACP_DRIVERS: AcpDriverSpec[] = [
  {
    id: 'claude-acp',
    label: 'Claude Code (ACP · Subscription)',
    family: 'claude',
    defaultModel: 'claude-sonnet-5-5',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
    async resolveCommand() {
      const claude = await which('claude');
      if (!claude) return null;
      const direct = await which('claude-agent-acp');
      if (direct) return { bin: direct, args: [] };
      const npx = await which('npx');
      return npx ? { bin: npx, args: ['-y', '@agentclientprotocol/claude-agent-acp'] } : null;
    },
  },
  {
    id: 'codex-acp',
    label: 'Codex CLI (ACP · ChatGPT Subscription)',
    family: 'openai',
    defaultModel: 'gpt-6.2-sol',
    models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    async resolveCommand() {
      const codex = await which('codex');
      if (!codex) return null;
      const direct = await which('codex-acp');
      if (direct) return { bin: direct, args: [] };
      const npx = await which('npx');
      return npx ? { bin: npx, args: ['-y', '@zed-industries/codex-acp'] } : null;
    },
  },
  {
    id: 'antigravity-acp',
    label: 'Antigravity / Gemini (ACP)',
    family: 'gemini',
    defaultModel: 'gemini-3-pro',
    models: ['gemini-3-pro', 'gemini-2.5-pro', 'gemini-2.5-flash'],
    resolveCommand: resolveAntigravityAcp,
  },
  {
    id: 'opencode-acp',
    label: 'OpenCode (ACP · 75+ Models)',
    family: 'open',
    defaultModel: 'default',
    models: ['default'],
    async resolveCommand() {
      const oc = await which('opencode');
      return oc ? { bin: oc, args: ['acp'] } : null;
    },
  },
];

export const PI_AI_PROVIDERS: Array<{
  id: Extract<ProviderKind, 'pi-anthropic' | 'pi-openai' | 'pi-google' | 'pi-openrouter'>;
  piProvider: 'anthropic' | 'openai' | 'google' | 'openrouter';
  envVar: string;
  label: string;
  family: ModelFamily;
  defaultModel: string;
  models: string[];
}> = [
  {
    id: 'pi-anthropic',
    piProvider: 'anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    label: 'Anthropic API (pi-ai · Surgical Context)',
    family: 'claude',
    defaultModel: 'claude-sonnet-4-6',
    models: ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  },
  {
    id: 'pi-openai',
    piProvider: 'openai',
    envVar: 'OPENAI_API_KEY',
    label: 'OpenAI API (pi-ai · Surgical Context)',
    family: 'openai',
    defaultModel: 'gpt-5.5',
    models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini'],
  },
  {
    id: 'pi-google',
    piProvider: 'google',
    envVar: 'GEMINI_API_KEY',
    label: 'Google Gemini API (pi-ai · Surgical Context)',
    family: 'gemini',
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-flash'],
  },
  {
    id: 'pi-openrouter',
    piProvider: 'openrouter',
    envVar: 'OPENROUTER_API_KEY',
    label: 'OpenRouter API (pi-ai · Multi-Family)',
    family: 'open',
    defaultModel: 'anthropic/claude-sonnet-4.6',
    models: ['anthropic/claude-sonnet-4.6', 'anthropic/claude-opus-4.7', 'openai/gpt-5.5', 'google/gemini-3.1-pro-preview', 'deepseek/deepseek-v3.2'],
  },
];

export function tierOfProvider(provider: ProviderKind): RuntimeTier {
  if (provider.endsWith('-acp')) return 'managed_cli';
  return 'owned';
}

export function familyOfProvider(provider: ProviderKind, model?: string): ModelFamily {
  if (provider === 'claude-acp' || provider === 'pi-anthropic') return 'claude';
  if (provider === 'codex-acp' || provider === 'pi-openai') return 'openai';
  if (provider === 'antigravity-acp' || provider === 'pi-google') return 'gemini';
  if (provider === 'fake') return 'fake';
  if (provider === 'pi-openrouter' && model) {
    const prefix = model.trim().toLowerCase().split('/')[0];
    if (prefix === 'anthropic') return 'claude';
    if (prefix === 'openai') return 'openai';
    if (prefix === 'google') return 'gemini';
  }
  return 'open';
}

export async function detectAllProviders(apiKeys: Partial<Record<string, string>> = {}): Promise<ProviderStatus[]> {
  const acpStatuses = await Promise.all(
    ACP_DRIVERS.map(async (d): Promise<ProviderStatus> => {
      const resolved = await d.resolveCommand();
      return {
        id: d.id,
        label: d.label,
        tier: 'managed_cli',
        family: d.family,
        available: Boolean(resolved),
        binaryPath: resolved ? `${resolved.bin} ${resolved.args.join(' ')}`.trim() : undefined,
        reason: resolved ? undefined : `CLI not found on PATH (${d.id})`,
        defaultModel: d.defaultModel,
        models: d.models,
      };
    }),
  );

  const piStatuses: ProviderStatus[] = PI_AI_PROVIDERS.map((p) => {
    const key = apiKeys[p.id] || apiKeys[p.envVar] || process.env[p.envVar];
    return {
      id: p.id,
      label: p.label,
      tier: 'owned',
      family: p.family,
      available: Boolean(key && key.trim().length > 0),
      reason: key ? undefined : `Set ${p.envVar} or configure key in Settings`,
      defaultModel: p.defaultModel,
      models: p.models,
    };
  });

  const fakeStatus: ProviderStatus = {
    id: 'fake',
    label: 'Demo / Offline Simulator (Zero Cost)',
    tier: 'owned',
    family: 'fake',
    available: true,
    defaultModel: 'fake-studio-v2',
    models: ['fake-studio-v2'],
  };

  return [...acpStatuses, ...piStatuses, fakeStatus];
}
