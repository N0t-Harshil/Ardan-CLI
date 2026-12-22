// Ardan CLI entry: argument parsing, subcommands, REPL bootstrap.
import fs from 'node:fs';
import path from 'node:path';
import { fullTerminal, printBanner, setTheme, readUserLine, dim, cyan, green, red, accent, bold } from './render.ts';
import { startRepl } from './repl.ts';
import { findJob, jobStatus, killJob, listJobs, logFile, reportJob, startJob, waitForJob } from './jobs.ts';
import { pluginCommand } from './plugins/install.ts';
import { McpServer } from './tools/mcp.ts';
import { forgetLogin } from './tools/oauth.ts';
import {
  autoPickProvider,
  installedOllamaModels,
  ollamaModel,
  createProvider,
  defaultModelFor,
  findApiKey,
  getApiBase,
  loadSettings,
  updateSettings,
  ollamaReachable,
} from './config.ts';
import { PROVIDER_META, resolveProviderName } from './providers/base.ts';

import { pickSession, runSetup } from './setup.ts';
import { readSecret } from './ui.ts';
import { enterWorktreeTool } from './tools/worktree.ts';
import type { Settings } from './types.ts';

export const VERSION = '0.6.0';

const USAGE = `${bold('Ardan')} ${dim(VERSION)} — open coding agent (openclaude-style architecture)

${bold('Usage')}
  ardan                       interactive REPL
  ardan "<task>"              one-shot agent run (scripts, CI)
  cat log.txt | ardan "<task>"   the piped text goes along with the task
  echo "<task>" | ardan       piped: each line is a prompt, /command or !shell
  ardan --continue            resume the latest session for this folder
  ardan --resume [id]         pick an earlier session to continue
  ardan setup                 choose the AI provider, key and model

${bold('Options')}
  -p, --provider <name>       ollama | anthropic | openai | gemini | groq | mistral | openrouter | deepseek
  -m, --model <name>          model id (defaults per provider; see: ardan models)
  -y, --yes                   auto-accept tool calls (for scripts/CI)
      --check <command>       run after edits; failures go back to the model (e.g. "npm test")
      --json                  one-shot: print one JSON result on stdout, progress on stderr
      --stream-json           one-shot: every event as a JSON line, then the result
      --allow <rule>          allow without asking, e.g. "Bash(npm test)"; may be repeated, as may --deny
      --max-turns <n>         stop after this many steps
      --effort <level>        low | medium | high, for this run
      --system <text>         extra instructions for this run
      --worktree <name>       work in a separate git worktree and branch
      --bg [--name <name>]    run the task in the background (add --yes to let it change files)
      --plan                  start in plan mode (read-only tools)
      --cwd <dir>             working directory (default: current)
      --resume [id]           resume a session (no id: pick from a list)
  -c, --continue              resume latest session
      --fork                  with --resume/--continue: branch into a new session
  -h, --help                  this help
  -v, --version               version

${bold('Subcommands')}
  ardan providers             available providers + key status
  ardan models [provider]     list models from the API
  ardan keys list             which API keys are configured
  ardan keys set <provider>   asks for the key, so it stays out of your shell history
  ardan keys test [provider]  verify reachability/keys
  ardan mcp list              configured MCP servers
  ardan mcp add <name> [--env KEY=value] -- <command> [args...]
  ardan mcp add <name> <https://address> [--header "Authorization: Bearer ..."]
  ardan mcp login | logout | remove <name>
  ardan plugin install <owner/repo[/path] | git url | ./folder>   add skills, commands, agents
  ardan plugin list | update [name] | remove <name>

${bold('Env')}   ARDAN_PROVIDER, ARDAN_MODEL, ARDAN_PERMISSIONS=ask|acceptEdits|bypass,
  ARDAN_REASONING_EFFORT=low|medium|high, ARDAN_DISABLE_CRON, ARDAN_DISABLE_TASK_NOTIFICATIONS
  keys: ANTHROPIC_API_KEY GEMINI_API_KEY OPENAI_API_KEY GROQ_API_KEY MISTRAL_API_KEY OPENROUTER_API_KEY DEEPSEEK_API_KEY
  settings: ~/.ardan/settings.json (permissions, maxTokens, alwaysThinking, maxThinkingTokens,
    lspServers for the Diagnostics tool, mcpServers, custom providers)`;

/* ---------------------------------------------------------- arg parsing */
const dashDash = process.argv.indexOf('--');
const ownArgs = dashDash === -1 ? process.argv : process.argv.slice(0, dashDash);
const HELP = ownArgs.includes('-h') || ownArgs.includes('--help');
const VERSION_FLAG = ownArgs.includes('-v') || ownArgs.includes('--version');

if (VERSION_FLAG) {
  console.log(VERSION);
  process.exit(0);
}
if (HELP) {
  console.log(USAGE);
  process.exit(0);
}

const argv = process.argv.slice(2);
const positional: string[] = [];
const flags: Record<string, string | boolean> = {};
const BOOL_FLAGS = new Set(['yes', 'plan', 'continue', 'fork', 'json', 'stream-json', 'bg', 'follow']);
const VALUE_FLAGS = ['provider', 'model', 'check', 'name', 'cwd', 'resume', 'timeout', 'header', 'env', 'allow', 'deny', 'max-turns', 'effort', 'system', 'worktree'];
const SHORTS: Record<string, string> = {
  p: 'provider', m: 'model', y: 'yes', c: 'continue', f: 'follow',
};

const lists: Record<string, string[]> = { header: [], env: [], allow: [], deny: [] }; // may be given more than once

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--') {
    // everything after `--` is positional, verbatim (e.g. `mcp add x -- npx -y pkg`)
    positional.push(...argv.slice(i + 1));
    break;
  }
  if (!/^-(-.|[a-z]$)/i.test(arg)) {
    positional.push(arg);
    continue;
  }
  const name = arg.startsWith('--') ? arg.slice(2) : SHORTS[arg.slice(1)] || '';
  if (BOOL_FLAGS.has(name)) flags[name] = true;
  else if (VALUE_FLAGS.includes(name)) {
    const value = argv[++i];
    if (value === undefined && name !== 'resume') fail(`${arg} needs a value`);
    lists[name]?.push(value);
    flags[name] = value ?? true;
  } else {
    // taking it for something else could swallow the task or drop a safety option
    fail(`unknown option ${arg} (see ardan --help; to use it as text, put -- before the task)`);
  }
}

function fail(message: string): never {
  console.error(red(`✖ ${message}`));
  process.exit(1);
}

/* --------------------------------------------------------- subcommands */
const subcommand = positional[0];
let settings: Settings;
try {
  settings = loadSettings();
  setTheme(settings.theme);
} catch (error) {
  console.error(red(`✖ ${(error as Error).message}`));
  process.exit(1);
}

function saveKey(provider: string, key: string): void {
  const name = resolveProviderName(provider);
  const providers = { ...settings.providers, [name]: { ...settings.providers?.[name], apiKey: key } };
  updateSettings({ providers: providers as Settings['providers'] });
}

if (subcommand === 'keys') {
  const action = positional[1] || 'list';
  if (action === 'set') {
    const provider = positional[2];
    const key = positional[3] || (provider && fullTerminal() ? await readSecret(`${provider} key (hidden): `) : undefined);
    if (!provider || !key) {
      console.log('usage: ardan keys set <provider>   (asks for the key)');
      process.exit(1);
    }
    saveKey(provider, key);
    console.log(green(`✔ ${provider} key saved to ~/.ardan/settings.json`));
    process.exit(0);
  }
  if (action === 'test') {
    const names = positional[2] ? [positional[2]] : Object.keys(PROVIDER_META);
    for (const name of names) {
      try {
        const target = createProvider(name, undefined, settings);
        const health = (await target.health?.()) ?? 'no health check available';
        const ok = !/^(unreachable|no API|HTTP)/.test(health);
        console.log(`  ${cyan(name.padEnd(11))} ${ok ? green(health) : dim(health)}`);
      } catch (error) {
        console.log(`  ${cyan(name.padEnd(11))} ${dim((error as Error).message)}`);
      }
    }
    process.exit(0);
  }
  // list (default)
  for (const provider of Object.keys(PROVIDER_META)) {
    let marker: string;
    if (provider === 'ollama') {
      marker = ollamaReachable(getApiBase('ollama', settings) as string)
        ? green('✔ running locally (no key needed)')
        : dim('not running — start with: ollama serve');
    } else {
      const found = findApiKey(provider, settings);
      marker = found ? green('✔ key configured') : dim('no key (env or: ardan keys set ' + provider + ')');
    }
    console.log(`  ${cyan(provider.padEnd(11))} ${marker}`);
  }
  process.exit(0);
}

if (subcommand === 'mcp') {
  const action = positional[1];
  const serverMap = { ...(settings.mcpServers || {}) } as NonNullable<Settings['mcpServers']>;
  if (action === 'add') {
    const name = positional[2];
    const rest = positional.slice(3);
    if (!name || !rest.length) {
      console.log('usage: ardan mcp add <name> <https://address> [--header "Name: value"]\n       ardan mcp add <name> [--env KEY=value] -- <command> [args...]');
      process.exit(1);
    }
    const pairs = (entries: string[], separator: string): Record<string, string> => Object.fromEntries(entries.map((entry) => {
      const at = entry.indexOf(separator);
      if (at < 1) fail(`"${entry}" should look like Name${separator}value`);
      return [entry.slice(0, at).trim(), entry.slice(at + 1).trim()];
    }));
    serverMap[name] = /^https?:\/\//.test(rest[0])
      ? { url: rest[0], headers: pairs(lists.header, ':') }
      : { command: rest[0], args: rest.slice(1), env: pairs(lists.env, '=') };
    updateSettings({ mcpServers: serverMap });
    console.log(
      green(`✔ MCP server '${name}' saved — restart ardan to connect:\n  ${rest.join(' ')}`),
    );
    process.exit(0);
  }
  if (action === 'login' || action === 'logout') {
    const name = positional[2];
    const config = serverMap[name];
    if (!config?.url) fail(name ? `no web MCP server named '${name}' (see: ardan mcp list)` : `usage: ardan mcp ${action} <name>`);
    if (action === 'logout') forgetLogin(config.url);
    else {
      const server = new McpServer(name, config);
      try {
        // the refusal says where to log in and what for
        await server.connect().then(() => console.log(green('✔ already connected, no login needed')), async (error: Error) => {
          if (!server.loginChallenge) throw error;
          await server.login((address) => console.log(`Log in with your browser. If it does not open, go to:\n${address}`));
          console.log(green(`✔ logged in to '${name}'`));
        });
      } catch (error) {
        fail((error as Error).message);
      } finally {
        server.stop();
      }
    }
    process.exit(0);
  }
  if (action === 'remove') {
    const name = positional[2];
    if (!name || !serverMap[name]) {
      console.log(name ? red(`no MCP server named '${name}'`) : 'usage: ardan mcp remove <name>');
      process.exit(1);
    }
    delete serverMap[name];
    updateSettings({ mcpServers: serverMap });
    console.log(green(`✔ removed '${name}'`));
    process.exit(0);
  }
  console.log(bold('MCP servers'));
  if (!Object.keys(serverMap).length) {
    console.log(dim('  none configured — add one: ardan mcp add files -- npx -y @modelcontextprotocol/server-filesystem .'));
  }
  for (const [name, config] of Object.entries(serverMap)) {
    console.log(`  ${cyan(name)}  ${dim(config.url || [config.command, ...(config.args || [])].join(' '))}`);
  }
  process.exit(0);
}

if (['plugin', 'plugins', 'skill', 'skills'].includes(subcommand)) {
  try {
    const result = await pluginCommand(positional.slice(1), async (summary) => {
      console.log(summary);
      if (flags.yes) return true;
      if (!process.stdin.isTTY) throw new Error('not a terminal: add --yes to confirm');
      return /^y(es)?$/i.test((await readUserLine('  continue? [y/n] ')).trim());
    });
    console.log(result);
    process.exit(0);
  } catch (error) {
    console.error(red(`✖ ${(error as Error).message}`));
    process.exit(1);
  }
}

if (subcommand === 'providers') {
  const chosen = settings.defaultProvider || autoPickProvider(settings);
  for (const [provider, model] of Object.entries(PROVIDER_META)) {
    const available =
      provider === 'ollama'
        ? ollamaReachable(getApiBase('ollama', settings) as string)
        : Boolean(findApiKey(provider, settings));
    const mark = available ? green('●') : dim('○');
    const current = provider === chosen ? accent('  ← default') : '';
    console.log(`  ${mark} ${cyan(provider.padEnd(11))} ${model}${provider === 'ollama' ? ' (local, free)' : ''}${current}`);
  }
  console.log(dim(`  default picked from ~/.ardan/settings.json → ${chosen}`));
  process.exit(0);
}

if (subcommand === 'models') {
  const name = positional[1] || settings.defaultProvider || autoPickProvider(settings);
  try {
    const target = createProvider(name, undefined, settings);
    const models = (await target.listModels?.()) || [];
    if (!models.length) {
      console.log(dim(`no models listed for ${name} (or the provider does not expose a list API)`));
      process.exit(0);
    }
    console.log(cyan(`${name} (${models.length}):`));
    for (const model of models) console.log(`  ${model}`);
  } catch (error) {
    console.error(red(`✖ ${(error as Error).message}`));
    process.exit(1);
  }
  process.exit(0);
}

/* ------------------------------------------------- background sessions */
if (['ps', 'logs', 'kill', 'wait'].includes(subcommand) && positional.length <= 2) {
  try {
    if (subcommand === 'ps') {
      const jobs = listJobs().slice(0, 20);
      if (!jobs.length) console.log(dim('no background sessions; start one: ardan --bg --yes "<task>"'));
      for (const job of jobs) {
        const status = jobStatus(job);
        const paint = status === 'running' ? cyan : status === 'done' ? green : red;
        const minutes = Math.round(((job.ended || Date.now()) - job.started) / 60_000);
        console.log(`  ${paint(status.padEnd(8))} ${bold(job.name || job.id)}  ${dim(`${minutes}m · ${job.cwd}`)}\n           ${job.task.replace(/\s+/g, ' ').slice(0, 100)}`);
      }
      process.exit(0);
    }
    const job = findJob(positional[1]);
    if (subcommand === 'kill') {
      await killJob(job);
      console.log(green(`✔ stopped ${job.name || job.id}`));
      process.exit(0);
    }
    if (subcommand === 'logs') {
      let shown = 0;
      const print = () => {
        const log = fs.readFileSync(logFile(job.id));
        process.stdout.write(log.subarray(shown));
        shown = log.length;
      };
      print();
      if (flags.follow) await waitForJob(job.id, Infinity, print);
      process.exit(0);
    }
    const limit = /^(\d+)([smh]?)$/.exec(String(flags.timeout ?? ''));
    if (flags.timeout !== undefined && !limit) throw new Error('--timeout takes a number and s, m or h, e.g. 30m');
    const unit = { s: 1_000, m: 60_000, h: 3_600_000 }[limit?.[2] || 's']!;
    const status = await waitForJob(job.id, limit ? Number(limit[1]) * unit : Infinity);
    console.log(`${job.name || job.id}: ${status}`);
    process.exit(status === 'done' ? 0 : status === 'running' ? 124 : 1);
  } catch (error) {
    console.error(red(`✖ ${(error as Error).message}`));
    process.exit(1);
  }
}

if (flags.bg) {
  try {
    if (!positional.length) throw new Error('--bg needs a task: ardan --bg --yes "<task>"');
    const name = typeof flags.name === 'string' ? flags.name : undefined;
    const args = argv.filter((arg, index) => arg !== '--bg' && arg !== '--name' && argv[index - 1] !== '--name');
    const job = startJob(args, positional.join(' '), name);
    const label = job.name || job.id;
    console.log(green(`✔ running in the background: ${label}`));
    if (!flags.yes) console.log(dim('  without --yes it can read, but anything that needs permission is refused'));
    console.log(dim(`  ardan logs ${label} -f   ·   ardan wait ${label}   ·   ardan kill ${label}`));
    process.exit(0);
  } catch (error) {
    console.error(red(`✖ ${(error as Error).message}`));
    process.exit(1);
  }
}
reportJob();

/* ----------------------------------------------------------------- main */
let workdir = path.resolve(typeof flags.cwd === 'string' ? (flags.cwd as string) : process.cwd());
if (!fs.existsSync(workdir)) {
  console.error(red(`✖ --cwd '${workdir}' does not exist`));
  process.exit(1);
}
if (typeof flags.worktree === 'string') {
  const state = new Map<string, unknown>();
  const outcome = await enterWorktreeTool().run({ name: flags.worktree }, { workdir, sessionId: 'start', signal: new AbortController().signal, state });
  if (!outcome.ok) fail(outcome.output);
  workdir = String(state.get('workdirRequested'));
}
process.chdir(workdir);
if (flags['max-turns'] !== undefined) {
  if (!/^[1-9]\d*$/.test(String(flags['max-turns']))) fail('--max-turns takes a number');
  process.env.ARDAN_MAX_TURNS = String(flags['max-turns']);
}
if (flags.effort !== undefined) {
  if (!['low', 'medium', 'high'].includes(String(flags.effort))) fail('--effort takes low, medium or high');
  process.env.ARDAN_REASONING_EFFORT = String(flags.effort);
}

/** Text piped in next to a task. A pipe that stays silent is not waited for: scripts often leave one open. */
async function readPiped(): Promise<string | undefined> {
  let kind: fs.Stats;
  try {
    kind = fs.fstatSync(0);
  } catch {
    return undefined;
  }
  if (process.stdin.isTTY || kind.isCharacterDevice()) return undefined; // a terminal or /dev/null (isFIFO is false for pipes on Windows)
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1500);
    process.stdin.on('data', (chunk) => {
      clearTimeout(timer);
      chunks.push(chunk);
    }).on('end', resolve).on('error', resolve);
  });
  process.stdin.removeAllListeners('data').pause();
  const text = Buffer.concat(chunks).toString('utf8').trim();
  // the end of a log matters most
  return text.length > 100_000 ? `[only the last 100000 of ${text.length} characters]\n${text.slice(-100_000)}` : text || undefined;
}

const setup = subcommand === 'setup' && positional.length === 1;
const prompt = positional.length && !setup ? positional.join(' ') : undefined;
const fullScreen = fullTerminal() && !prompt;
const named = (typeof flags.provider === 'string' ? flags.provider : undefined) || process.env.ARDAN_PROVIDER;

if (setup && !fullScreen) fail('setup needs a terminal; in scripts set ARDAN_PROVIDER, ARDAN_MODEL and the API key variable');
let chosenProvider = resolveProviderName(named || settings.defaultProvider || autoPickProvider(settings));
/** Undefined when Ollama is not in use or not running. */
let localModels = chosenProvider === 'ollama' ? await installedOllamaModels(settings) : undefined;
// someone who chose a provider before gets told what is wrong with it instead
const nothingToUse = fullScreen && !named && !settings.defaultProvider && !localModels?.length && !findApiKey(chosenProvider, settings);
if (setup || nothingToUse) {
  if (!(await runSetup(settings))) {
    console.log(dim('  nothing was changed; run "ardan setup" when you are ready'));
    process.exit(0);
  }
  chosenProvider = settings.defaultProvider;
  localModels = chosenProvider === 'ollama' ? await installedOllamaModels(settings) : undefined;
}
const chosenModel =
  (typeof flags.model === 'string' ? flags.model : undefined) ||
  process.env.ARDAN_MODEL ||
  (localModels ? await ollamaModel(settings) : undefined) ||
  settings.providers?.[chosenProvider]?.model ||
  defaultModelFor(chosenProvider);

let printJson: ((result: object) => void) | undefined;
let onEvent: ((event: object) => void) | undefined;
if (flags.json || flags['stream-json']) {
  if (!prompt) {
    console.error(red('✖ --json needs a task: ardan --json "<task>"'));
    process.exit(1);
  }
  const stdout = process.stdout.write.bind(process.stdout);
  printJson = (result) => void stdout(`${JSON.stringify(flags['stream-json'] ? { type: 'result', ...result } : result)}\n`);
  if (flags['stream-json']) onEvent = (event) => void stdout(`${JSON.stringify(event)}\n`);
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
}

let problem: string | undefined;
if (chosenProvider === 'ollama') {
  if (!localModels) problem = 'Ollama is not running: open its app or run "ollama serve"';
  else if (!localModels.length) problem = 'Ollama has no model yet: run "ollama pull qwen2.5-coder:7b"';
}
printBanner({ version: VERSION, provider: chosenProvider, model: chosenModel, folder: workdir, problem }, fullScreen);

let resumeId = typeof flags.resume === 'string' ? flags.resume : undefined;
if (flags.resume === true) {
  if (!fullScreen) fail('--resume needs a session id here (ardan --continue takes the latest)');
  resumeId = await pickSession(workdir);
}

// not awaited: on exit the REPL lets the event loop drain naturally, and an
// unsettled top-level await would turn that into exit code 13
void startRepl({
  workdir,
  providerName: chosenProvider,
  modelOverride: chosenModel,
  resumeId,
  continueFlag: Boolean(flags.continue),
  fork: Boolean(flags.fork),
  autoYes: Boolean(flags.yes) || process.env.ARDAN_AUTO_ACCEPT === '1',
  planMode: Boolean(flags.plan),
  oneShot: prompt,
  check: typeof flags.check === 'string' ? flags.check : undefined,
  printJson,
  onEvent,
  piped: prompt ? await readPiped() : undefined,
  extraSystem: typeof flags.system === 'string' ? flags.system : undefined,
  rules: { allow: lists.allow, deny: lists.deny },
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
