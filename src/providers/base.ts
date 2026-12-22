import type { Settings } from '../types.ts';

export interface ProviderMeta {
  name: string;
  model: string;
}

/** Every provider with its default model. Checked against their docs on 2026-12-22. */
export const PROVIDER_META: Record<string, string> = {
  ollama: 'qwen2.5-coder:14b',
  anthropic: 'claude-sonnet-5-6',
  gemini: 'gemini-3.8-flash',
  openai: 'gpt-6.2-sol',
  groq: 'openai/gpt-oss-120b',
  mistral: 'mistral-medium-latest',
  openrouter: 'deepseek/deepseek-chat',
  deepseek: 'deepseek-flash',
};

export const DEFAULTS = {
  provider: 'ollama',
} as const;

const ALIASES: Record<string, string> = {
  claude: 'anthropic',
  gemini: 'gemini',
  google: 'gemini',
  gpt: 'openai',
  fast: 'groq',
};

export function resolveProviderName(name: string): string {
  const lowered = (name || '').toLowerCase().trim();
  if (ALIASES[lowered]) return ALIASES[lowered];
  return lowered;
}

export type { Settings };
