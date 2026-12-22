// Config layer: env-first (openclaude-style), then ~/.ardan/settings.json.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OllamaProvider } from './providers/ollama.ts';
import { AnthropicProvider } from './providers/anthropic.ts';
import { GeminiProvider } from './providers/gemini.ts';
import { OpenAICompatProvider } from './providers/openai.ts';
import { OpenAIResponsesProvider } from './providers/responses.ts';
import { buildFailover } from './providers/index.ts';
import {
  DEFAULTS,
  PROVIDER_META,
  resolveProviderName,
  type Settings,
} from './providers/base.ts';
import type { Provider } from './types.ts';

export function configDir(): string {
  return process.env.ARDAN_CONFIG_DIR || path.join(os.homedir(), '.ardan');
}

export function settingsPath(): string {
  return path.join(configDir(), 'settings.json');
}

/** Throws on a broken file: ignoring it would drop guard hooks, and saving would erase it. */
function readStored(): Partial<Settings> {
  const file = settingsPath();
  if (!fs.existsSync(file)) return {}; // fresh install
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read ${file}: ${(error as Error).message}`);
  }
}

export function loadSettings(): Settings {
  const stored = readStored();
  return {
    defaultProvider: stored.defaultProvider || process.env.ARDAN_PROVIDER || '', // empty = auto-pick
    model:
      process.env.ARDAN_MODEL ||
      stored.model ||
      undefined,
    permissions:
      (process.env.ARDAN_PERMISSIONS as Settings['permissions']) ||
      stored.permissions ||
      'ask',
    maxTurns: Number(process.env.ARDAN_MAX_TURNS || stored.maxTurns || 30),
    maxTokens: Number(stored.maxTokens) || undefined,
    providers: stored.providers || {},
    mcpServers: stored.mcpServers || {},
    hooks: stored.hooks || {},
    reasoningEffort:
      process.env.ARDAN_REASONING_EFFORT || stored.reasoningEffort || undefined,
    alwaysThinking: Boolean(stored.alwaysThinking || process.env.ARDAN_ALWAYS_THINKING),
    maxThinkingTokens: Number(stored.maxThinkingTokens ?? 4096),
    lspServers: stored.lspServers || {},
    permissionRules: stored.permissionRules || {},
    statusLine: typeof stored.statusLine === 'string' ? stored.statusLine : undefined,
    bell: stored.bell !== false,
    theme: stored.theme === 'light' ? 'light' : 'dark',
    contextTokens: Number(stored.contextTokens) || undefined,
    agentRouting: stored.agentRouting || {},
  } satisfies Settings;
}

/**
 * Merge `patch` into settings.json. Works on the stored file, not the loaded
 * settings, so environment overrides (ARDAN_PERMISSIONS=bypass) never become
 * permanent.
 */
export function updateSettings(patch: Partial<Settings>): void {
  const stored = readStored();
  fs.mkdirSync(configDir(), { recursive: true });
  // holds API keys: owner-only when created (POSIX)
  fs.writeFileSync(settingsPath(), JSON.stringify({ ...stored, ...patch }, null, 2), { mode: 0o600 });
}

/* ------------------------------------------------------------------ keys */

const ENV_KEYS: Record<string, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
};

export function findApiKey(provider: string, settings: Settings): string | undefined {
  const fromSettings = settings.providers?.[provider]?.apiKey;
  if (fromSettings) return fromSettings;
  const envNames = ENV_KEYS[provider] || [];
  for (const env of envNames) {
    const value = process.env[env];
    if (value) return value;
  }
  return undefined;
}

export function getApiBase(provider: string, settings: Settings): string | undefined {
  const custom = settings.providers?.[provider];
  if (custom?.apiBase) return custom.apiBase;
  switch (resolveProviderName(provider)) {
    case 'openai':
      return process.env.OPENAI_BASE_URL || providerDefaultBase('openai');
    case 'groq':
      return process.env.GROQ_BASE_URL || providerDefaultBase('groq');
    case 'mistral':
      return process.env.MISTRAL_BASE_URL || providerDefaultBase('mistral');
    case 'openrouter':
      return process.env.OPENROUTER_BASE_URL || providerDefaultBase('openrouter');
    case 'deepseek':
      return providerDefaultBase('deepseek');
    case 'ollama':
      return (
        process.env.ARDAN_OLLAMA_BASE_URL ||
        process.env.OLLAMA_BASE_URL ||
        providerDefaultBase('ollama')
      );
    case 'anthropic': {
      const a = process.env.ANTHROPIC_BASE_URL;
      if (a) return a.replace(/\/v1\/?$/, '');
      return providerDefaultBase('anthropic');
    }
    default:
      return custom?.apiBase;
  }
}

const BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://localhost:11434',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

function providerDefaultBase(name: string): string | undefined {
  return BASE_URLS[name];
}

export function defaultModelFor(provider: string): string {
  const env = process.env['ARDAN_MODEL'];
  if (env) return env;
  return PROVIDER_META[provider] || '';
}

/* ----------------------------------------------------------- constructing */

export function createProvider(
  providerName: string,
  modelOverride: string | undefined,
  settings: Settings,
): Provider {
  const name = resolveProviderName(providerName);
  const model = modelOverride || settings.providers?.[name]?.model || defaultModelFor(name);
  const meta = { name, model };
  // reasoning counts towards the limit, so these need more room
  const maxTokens = settings.maxTokens || (['anthropic', 'openai', 'gemini', 'deepseek'].includes(name) ? 16_000 : undefined);

  if (name === 'ollama') {
    return new OllamaProvider(meta, getApiBase(name, settings) as string, maxTokens);
  }
  if (name === 'anthropic') {
    const key = findApiKey(name, settings);
    if (!key) throw new Error(`ANTHROPIC_API_KEY is not set. Export it or save with: ardan keys set anthropic`);
    return new AnthropicProvider(meta, key, getApiBase(name, settings), {
      maxTokens,
      reasoningEffort: settings.reasoningEffort,
      alwaysThinking: settings.alwaysThinking,
      maxThinkingTokens: settings.maxThinkingTokens,
    });
  }
  if (name === 'gemini') {
    const key = findApiKey(name, settings);
    if (!key) throw new Error(`GEMINI_API_KEY is not set. Export it or save with: ardan keys set gemini`);
    return new GeminiProvider(meta, key, {
      maxTokens,
      maxThinkingTokens: settings.alwaysThinking ? settings.maxThinkingTokens : undefined,
    });
  }

  // OpenAI-compatible family (incl. custom providers).
  const key = findApiKey(name, settings);
  const base = getApiBase(name, settings);
  if (!key && !base?.includes('localhost')) {
    throw new Error(
      `API key for '${name}' not found. Set the env var, or save with: ardan keys set ${name}`,
    );
  }
  const headers: Record<string, string> = {};
  if (name === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/ardan-cli';
    headers['X-Title'] = 'Ardan';
  }
  const Adapter = base?.startsWith('https://api.openai.com/') ? OpenAIResponsesProvider : OpenAICompatProvider;
  return new Adapter(
    meta,
    base as string,
    key as string,
    headers,
    settings.reasoningEffort,
    maxTokens,
  );
}

/** Local endpoints never fail over: the user chose to keep their code on this machine. */
function isLocal(provider: string, settings: Settings): boolean {
  if (provider === 'ollama') return true;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(getApiBase(provider, settings) || '').hostname);
  } catch {
    return false;
  }
}

/** The provider for a session: `createProvider` plus whichever fallbacks are configured. */
export function createSessionProvider(name: string, model: string | undefined, settings: Settings): Provider {
  const primary = resolveProviderName(name);
  const provider = createProvider(primary, model, settings);
  if (isLocal(primary, settings)) return provider;
  const fallbacks = failoverChain(settings, primary)
    .slice(1)
    .filter((candidate) => candidate === 'ollama' || findApiKey(candidate, settings))
    .map((candidate) => createProvider(candidate, settings.providers?.[candidate]?.model || PROVIDER_META[candidate], settings));
  return buildFailover(provider, fallbacks);
}

/** Highest-priority chain for failover. */
export function failoverChain(settings: Settings, primary: string): string[] {
  const chain = [primary];
  for (const candidate of ['ollama', 'groq', 'deepseek']) {
    if (!chain.includes(candidate)) chain.push(candidate);
  }
  return chain;
}

/** Models Ollama can answer with right now, or undefined when it is not running. */
export async function installedOllamaModels(settings: Settings): Promise<string[] | undefined> {
  try {
    const response = await fetch(`${getApiBase('ollama', settings)}/api/tags`, { signal: AbortSignal.timeout(2000) });
    const names = ((await response.json())?.models || []).map((model: { name?: string }) => String(model.name || ''));
    return names.filter((name: string) => name && !/embed/.test(name));
  } catch {
    return undefined;
  }
}

/** The default is only a wish: use a model that is installed, a coding one if possible. */
export async function ollamaModel(settings: Settings): Promise<string> {
  const wanted = settings.providers?.ollama?.model || defaultModelFor('ollama');
  const installed = (await installedOllamaModels(settings)) || [];
  const has = (name: string) => installed.includes(name) || installed.includes(`${name}:latest`);
  return has(wanted) ? wanted : installed.find((name) => /cod(e|er)/.test(name)) || installed[0] || wanted;
}

/** Probe ollama without throwing. */
export function ollamaReachable(base: string): boolean {
  try {
    const probe = spawnSync(
      process.execPath,
      ['-e', `fetch(${JSON.stringify(`${base}/api/tags`)}).then(r=>process.exit(0)).catch(()=>process.exit(1))`],
      { timeout: 4000 },
    );
    return probe.status === 0;
  } catch {
    return false;
  }
}

export function autoPickProvider(settings: Settings): string {
  const pref = resolveProviderName(settings.defaultProvider);
  if (pref !== 'ollama') {
    if (findApiKey(pref, settings)) return pref;
  } else if (ollamaReachable(getApiBase('ollama', settings) as string)) {
    return 'ollama';
  }
  for (const name of ['ollama', 'anthropic', 'openai', 'gemini', 'groq', 'mistral', 'openrouter', 'deepseek']) {
    if (name === pref) continue;
    if (name === 'ollama') {
      if (ollamaReachable(getApiBase('ollama', settings) as string)) return name;
      continue;
    }
    if (findApiKey(name, settings)) return name;
  }
  return DEFAULTS.provider;
}
