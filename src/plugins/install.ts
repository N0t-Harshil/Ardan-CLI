// Plugin installer: `ardan plugin install|list|update|remove` and `/plugins`.
// A plugin is a folder with any of skills/, commands/, agents/, output-styles/,
// hooks/hooks.json and .mcp.json, or a single skill (SKILL.md at its root). It is copied to
// <config dir>/plugins/<name>, where loader.ts picks it up. Installing
// copies files. Hooks and MCP servers do run by themselves later, so the
// question before installing lists every one of them.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configDir } from '../session.ts';
import { describeExtras, pluginExtras, type Extras } from '../project.ts';
import { listMarkdown, parseFrontmatter } from './loader.ts';

const RECORD = '.ardan-plugin.json';

interface PluginRecord {
  source: string;
  commit?: string;
  /** The user agreed to its hooks and MCP servers, shown before installing. */
  runs?: boolean;
}

const pluginsRoot = (): string => path.join(configDir(), 'plugins');

/** `owner/repo[/sub/path]`, a git URL (`#sub/path` optional) or a local folder. */
export function parseSource(source: string): { local: string } | { url: string; subpath: string } {
  if (/^(https:\/\/|ssh:\/\/|git@)/.test(source)) {
    const [url, subpath = ''] = source.split('#');
    return { url, subpath };
  }
  const expanded = source.replace(/^~(?=[\\/])/, os.homedir());
  if (/^(\.{1,2}([\\/]|$)|[\\/]|[A-Za-z]:[\\/])/.test(expanded)) return { local: path.resolve(expanded) };
  const [owner, repo, ...rest] = source.split('/');
  if (/^\w[\w.-]*$/.test(owner) && /^\w[\w.-]*$/.test(repo || '')) {
    return { url: `https://github.com/${owner}/${repo}.git`, subpath: rest.join('/') };
  }
  throw new Error(`'${source}' is not owner/repo, a git URL or a folder (local folders start with ./)`);
}

function git(args: string[]): string {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    throw new Error(`git failed: ${(stderr || message).trim().slice(0, 300)}`);
  }
}

const subdirs = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== '.git').map((e) => e.name)
    : [];

/** What Ardan would load from a folder, as display lines. */
function describe(dir: string): string[] {
  const base = (file: string) => path.basename(file, '.md');
  const groups: Array<[string, string[]]> = [
    ['skills', [
      ...(fs.existsSync(path.join(dir, 'SKILL.md')) ? [path.basename(dir)] : []),
      ...subdirs(path.join(dir, 'skills')).filter((name) => fs.existsSync(path.join(dir, 'skills', name, 'SKILL.md'))),
    ]],
    ['commands', listMarkdown(path.join(dir, 'commands')).map((file) => `/${base(file)}`)],
    ['agents', listMarkdown(path.join(dir, 'agents')).map(base)],
    ['output styles', listMarkdown(path.join(dir, 'output-styles')).map(base)],
    ['hooks', fs.existsSync(path.join(dir, 'hooks', 'hooks.json')) ? ['yes'] : []],
    ['MCP servers', fs.existsSync(path.join(dir, '.mcp.json')) ? ['yes'] : []],
  ];
  return groups.filter(([, names]) => names.length).map(([label, names]) => `${label}: ${names.join(', ')}`);
}

/** Installable folders inside a repository that is not itself a plugin. */
function findNested(root: string, relative = '', depth = 0): string[] {
  if (depth > 3) return [];
  return subdirs(path.join(root, relative)).flatMap((name) => {
    const child = relative ? `${relative}/${name}` : name;
    return describe(path.join(root, child)).length ? [child] : findNested(root, child, depth + 1);
  });
}

function pluginName(dir: string, fallback: string): string {
  let name = fallback;
  try {
    name = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')).name || name;
  } catch {
    const skill = path.join(dir, 'SKILL.md');
    if (fs.existsSync(skill)) name = parseFrontmatter(fs.readFileSync(skill, 'utf8')).data.name || name;
  }
  return checkName(String(name).toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
}

/** Names become folder names that get deleted recursively, so keep them plain. */
function checkName(name: string): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`invalid plugin name '${name}'`);
  return name;
}

/** The folder a source stands for, cloned below `temp` when it is a repository. */
function fetchSource(source: string, parsed: ReturnType<typeof parseSource>, temp: string): { dir: string; fallback: string; record: PluginRecord } {
  let dir: string;
  let fallback: string;
  const record: PluginRecord = { source };
  if ('local' in parsed) {
    dir = parsed.local;
    fallback = path.basename(dir);
    record.source = dir; // so `update` works from any folder
  } else {
    const clone = path.join(temp, 'repo');
    git(['clone', '--quiet', '--depth', '1', '--', parsed.url, clone]);
    record.commit = git(['-C', clone, 'rev-parse', '--short', 'HEAD']);
    dir = path.resolve(clone, parsed.subpath);
    if (dir !== clone && !dir.startsWith(clone + path.sep)) throw new Error('path leaves the repository');
    fallback = path.basename(parsed.subpath || parsed.url).replace(/\.git$/, '');
  }
  if (!fs.existsSync(dir)) throw new Error(`no such folder: ${'local' in parsed ? dir : parsed.subpath}`);
  return { dir, fallback, record };
}

/** The source of a folder inside another source. */
const within = (source: string, sub: string): string =>
  `${source.replace(/\/$/, '')}${/^(https|ssh|git@)/.test(source) && !source.includes('#') ? '#' : '/'}${sub}`;

/** Everything a source offers: all of it, and each plugin or skill inside. */
export async function listInstallable(source: string): Promise<Array<{ source: string; name: string; hint: string }>> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ardan-plugin-'));
  try {
    const { dir } = fetchSource(source, parseSource(source), temp);
    const about = (folder: string): string => {
      try {
        return String(JSON.parse(fs.readFileSync(path.join(folder, '.claude-plugin', 'plugin.json'), 'utf8')).description || '');
      } catch {
        const skill = path.join(folder, 'SKILL.md');
        return fs.existsSync(skill) ? parseFrontmatter(fs.readFileSync(skill, 'utf8')).data.description || '' : '';
      }
    };
    const whole = describe(dir);
    const parts = [
      ...(whole.length ? [{ source, name: 'All of it', hint: whole.join('; ') }] : []),
      ...findNested(dir).map((sub) => ({ source: within(source, sub), name: sub, hint: about(path.join(dir, sub)) || describe(path.join(dir, sub)).join('; ') })),
    ];
    if (!parts.length) throw new Error('nothing to install there: expected SKILL.md, skills/, commands/, agents/ or output-styles/');
    return parts;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export type Confirm = (summary: string) => Promise<boolean>;

export async function installPlugin(source: string, confirm: Confirm): Promise<string> {
  const parsed = parseSource(source);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ardan-plugin-'));
  try {
    const { dir, fallback, record } = fetchSource(source, parsed, temp);

    const contents = describe(dir);
    if (!contents.length) {
      const nested = findNested(dir);
      throw new Error(
        nested.length
          ? `no plugin at the top level, but these can be installed:\n${nested.slice(0, 40).map((sub) => `  ${within(source, sub)}`).join('\n')}`
          : 'nothing to install: expected SKILL.md, skills/, commands/, agents/ or output-styles/',
      );
    }
    const name = pluginName(dir, fallback);
    const target = path.join(pluginsRoot(), name);
    const runs = describeExtras(pluginExtras(dir));
    record.runs = runs.length > 0;
    const summary = [
      `${fs.existsSync(target) ? 'Replace' : 'Install'} '${name}' from ${record.source}${record.commit ? ` @ ${record.commit}` : ''}`,
      ...contents.map((line) => `  ${line}`),
      ...(runs.length ? ['  It runs these programs on this computer by itself:', ...runs.map((line) => `    ${line}`)] : []),
      `  ${runs.length ? 'Programs run without asking again.' : 'These are instructions for the model.'} Only install from people you trust.`,
    ].join('\n');
    if (!(await confirm(summary))) return 'cancelled, nothing was installed';

    // Copy next to the target first, so a failed copy never loses the old version.
    fs.mkdirSync(pluginsRoot(), { recursive: true });
    const staged = fs.mkdtempSync(path.join(pluginsRoot(), '.staged-'));
    try {
      fs.cpSync(dir, staged, {
        recursive: true,
        // links could point the model at files outside the plugin
        filter: (from) => path.basename(from) !== '.git' && (from === dir || !fs.lstatSync(from).isSymbolicLink()),
      });
      fs.writeFileSync(path.join(staged, RECORD), JSON.stringify(record, null, 2));
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(staged, target);
    } finally {
      fs.rmSync(staged, { recursive: true, force: true });
    }
    return `installed '${name}' (${contents.join('; ')})`;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Hooks and MCP servers of the installed plugins whose list the user agreed to. */
export function installedExtras(): Pick<Extras, 'hooks' | 'mcpServers'> {
  const all: Pick<Extras, 'hooks' | 'mcpServers'> = { hooks: {}, mcpServers: {} };
  for (const name of installedPlugins()) {
    if (!readRecord(name)?.runs) continue; // installed before Ardan ran these, or copied by hand
    try {
      const { hooks, mcpServers } = pluginExtras(path.join(pluginsRoot(), name));
      for (const [event, entries] of Object.entries(hooks)) (all.hooks[event] ||= []).push(...entries);
      Object.assign(all.mcpServers, mcpServers);
    } catch (error) {
      console.error(`  ⚑ plugin ${name}: ${(error as Error).message}`);
    }
  }
  return all;
}

export const installedPlugins = (): string[] => subdirs(pluginsRoot()).filter((name) => !name.startsWith('.'));

function readRecord(name: string): PluginRecord | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(pluginsRoot(), name, RECORD), 'utf8'));
  } catch {
    return undefined; // copied in by hand
  }
}

function requireInstalled(name: string): string {
  if (!installedPlugins().includes(checkName(name))) throw new Error(`no plugin named '${name}' (see: ardan plugin list)`);
  return name;
}

export const PLUGIN_USAGE = `usage: ardan plugin install <owner/repo[/path] | git url | ./folder>
       ardan plugin list | update [name] | remove <name>`;

/** Shared by the subcommand and the REPL. Returns text to print; throws on failure. */
export async function pluginCommand(args: string[], confirm: Confirm): Promise<string> {
  const [action = 'list', name] = args;
  if (action === 'install' && name) return await installPlugin(name, confirm);
  if (action === 'remove' && name) {
    fs.rmSync(path.join(pluginsRoot(), requireInstalled(name)), { recursive: true, force: true });
    return `removed '${name}'`;
  }
  if (action === 'update') {
    const results: string[] = [];
    for (const plugin of name ? [requireInstalled(name)] : installedPlugins()) {
      const record = readRecord(plugin);
      try {
        results.push(record ? await installPlugin(record.source, confirm) : `skipped '${plugin}': not installed by ardan`);
      } catch (error) {
        if (name) throw error;
        results.push(`could not update '${plugin}': ${(error as Error).message}`);
      }
    }
    return results.join('\n') || 'no plugins installed';
  }
  if (action === 'list') {
    const lines = installedPlugins().map((plugin) => {
      const record = readRecord(plugin);
      return [
        `${plugin}  (${record ? `${record.source}${record.commit ? ` @ ${record.commit}` : ''}` : 'copied by hand'})`,
        ...describe(path.join(pluginsRoot(), plugin)).map((line) => `    ${line}`),
      ].join('\n');
    });
    return lines.join('\n') || `no plugins installed\n${PLUGIN_USAGE}`;
  }
  throw new Error(PLUGIN_USAGE);
}
