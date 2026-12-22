// First-run setup and the lists behind /model, /provider and /resume.
import { createProvider, defaultModelFor, findApiKey, getApiBase, installedOllamaModels, updateSettings } from './config.ts';
import { bold, cyan, dim, green, red, readUserLine, yellow } from './render.ts';
import { SessionStore } from './session.ts';
import { readSecret, selectOption } from './ui.ts';
import type { Settings } from './types.ts';

const PROVIDERS: Array<{ name: string; label: string; keys?: string }> = [
  { name: 'ollama', label: 'Ollama: free and private, runs on this computer' },
  { name: 'anthropic', label: 'Anthropic: Claude', keys: 'https://platform.claude.com/settings/keys' },
  { name: 'openai', label: 'OpenAI: GPT', keys: 'https://platform.openai.com/api-keys' },
  { name: 'gemini', label: 'Google: Gemini', keys: 'https://aistudio.google.com/apikey' },
  { name: 'openrouter', label: 'OpenRouter: hundreds of models with one key', keys: 'https://openrouter.ai/settings/keys' },
  { name: 'groq', label: 'Groq: very fast open models', keys: 'https://console.groq.com/keys' },
  { name: 'deepseek', label: 'DeepSeek', keys: 'https://platform.deepseek.com/api_keys' },
  { name: 'mistral', label: 'Mistral', keys: 'https://console.mistral.ai/api-keys' },
];

/** Remember a choice for the next start. */
export function saveChoice(settings: Settings, provider: string, patch: { model?: string; apiKey?: string; apiBase?: string }): void {
  settings.providers = { ...settings.providers, [provider]: { type: 'openai', ...settings.providers?.[provider], ...patch } };
  settings.defaultProvider = provider;
  updateSettings({ providers: settings.providers, defaultProvider: provider });
}

/** Resolves to undefined when cancelled or when the provider lists no models. */
export async function pickModel(provider: string, settings: Settings, current?: string): Promise<string | undefined> {
  const models = (await createProvider(provider, undefined, settings).listModels?.()) || [];
  const preferred = [current, defaultModelFor(provider)].filter((model, index, all): model is string =>
    Boolean(model) && models.includes(model!) && all.indexOf(model) === index);
  const ordered = [...preferred, ...models.filter((model) => !preferred.includes(model))];
  if (!ordered.length) {
    console.log(yellow(`  ${provider} did not list any models; name one with /model <name>`));
    return undefined;
  }
  const choice = await selectOption(ordered.map((model) => (model === current ? `${model}  (current)` : model)), { filter: true });
  return choice === null ? undefined : ordered[choice];
}

/** Choose a provider and make sure it can be used. Resolves to its name, or undefined when cancelled. */
export async function pickProvider(settings: Settings): Promise<string | undefined> {
  const custom = Object.keys(settings.providers || {}).filter((name) => !PROVIDERS.some((entry) => entry.name === name));
  const names = [...PROVIDERS.map((entry) => entry.name), ...custom];
  const labels = [
    ...PROVIDERS.map((entry) => `${entry.label}${entry.keys && findApiKey(entry.name, settings) ? '  ✔ key saved' : ''}`),
    ...custom,
    'Another server that speaks the OpenAI protocol (LM Studio, vLLM, ...)',
  ];
  const choice = await selectOption(labels);
  if (choice === null) return undefined;
  if (choice === names.length) return await addServer(settings);

  const name = names[choice];
  if (name === 'ollama') {
    const models = await installedOllamaModels(settings);
    if (models?.length) return name;
    console.log(models
      ? `\n  Ollama is running but has no model yet. In another terminal:\n\n    ${cyan('ollama pull qwen2.5-coder:7b')}\n`
      : `\n  Ollama is not running. Install it from ${cyan('https://ollama.com/download')}, start it, then:\n\n    ${cyan('ollama pull qwen2.5-coder:7b')}\n`);
    console.log(dim('  Then run ardan again. About 5 GB; smaller computers: llama3.2:3b'));
    return undefined;
  }
  if (custom.includes(name) || findApiKey(name, settings)) return name;

  console.log(`\n  Get a key at ${cyan(PROVIDERS[choice].keys!)}`);
  while (true) {
    const apiKey = (await readSecret('  Paste it here (hidden): '))?.trim();
    if (!apiKey) return undefined;
    const trial = { ...settings, providers: { ...settings.providers, [name]: { type: 'openai' as const, ...settings.providers?.[name], apiKey } } };
    const health = (await createProvider(name, undefined, trial).health?.()) || '';
    if (/rejected/.test(health)) {
      console.log(red('  ✖ that key was not accepted, try again (Enter alone cancels)'));
      continue;
    }
    if (/^unreachable/.test(health)) console.log(yellow(`  ⚑ could not check the key: ${health}`));
    else console.log(green('  ✔ key works'));
    saveChoice(settings, name, { apiKey });
    return name;
  }
}

async function addServer(settings: Settings): Promise<string | undefined> {
  const apiBase = (await readUserLine('  Address (e.g. http://localhost:1234/v1): ')).trim().replace(/\/$/, '');
  if (!/^https?:\/\/\S+$/.test(apiBase)) {
    if (apiBase) console.log(red('  ✖ the address must start with http:// or https://'));
    return undefined;
  }
  const name = (await readUserLine('  A short name for it: ')).trim().toLowerCase().replace(/[^\w-]+/g, '-') || 'custom';
  if (PROVIDERS.some((entry) => entry.name === name)) {
    console.log(red(`  ✖ "${name}" is a built-in provider, pick another name`));
    return undefined;
  }
  const apiKey = (await readSecret('  Key (Enter if it needs none): '))?.trim() || 'none';
  saveChoice(settings, name, { apiBase, apiKey });
  return name;
}

/** Provider, key and model, saved for the next start. False when cancelled. */
export async function runSetup(settings: Settings): Promise<boolean> {
  console.log(`\n  ${bold('Which AI should Ardan use?')} ${dim('(change it any time with /provider)')}\n`);
  const provider = await pickProvider(settings);
  if (!provider) return false;
  console.log(`\n  ${bold('Which model?')}\n`);
  const model = await pickModel(provider, settings, settings.providers?.[provider]?.model);
  saveChoice(settings, provider, model ? { model } : {});
  return true;
}

/** Choose one of this folder's sessions by its first message. */
export async function pickSession(workdir: string, except?: string): Promise<string | undefined> {
  const sessions = SessionStore.list(workdir).filter((session) => session.id !== except && session.preview !== '(empty)');
  if (!sessions.length) {
    console.log(dim('  no earlier sessions in this folder'));
    return undefined;
  }
  const choice = await selectOption(
    sessions.map((session) => `${new Date(session.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}  ${session.preview}`),
    { filter: true },
  );
  return choice === null ? undefined : sessions[choice].id;
}
