// What comes with a project or a plugin instead of from the user's own
// settings: hooks, MCP servers, permission rules and memory files. Anything
// that would run a program or loosen a permission needs the user's trust first.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './session.ts';
import type { HookEntry } from './plugins/hooks.ts';
import type { McpServerConfig, Settings } from './types.ts';

export interface Extras {
  hooks: Record<string, HookEntry[]>;
  mcpServers: Record<string, McpServerConfig>;
  permissionRules: NonNullable<Settings['permissionRules']>;
}

/** What one project or plugin brings; nothing in it runs before the user agrees. */
export interface Bundle extends Extras {
  /** Its folder. */
  id: string;
  label: string;
  /** Plugins only hold their own files, so any change there counts. */
  whole: boolean;
}

const readJson = (file: string): any => {
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read ${file}: ${(error as Error).message}`);
  }
};

/** Ardan's flat list, or the published plugin format with a list of hooks per matcher. */
export function normalizeHooks(raw: unknown, plugin?: string, from = plugin): Record<string, HookEntry[]> {
  const out: Record<string, HookEntry[]> = {};
  for (const [event, groups] of Object.entries((raw && typeof raw === 'object' ? raw : {}) as Record<string, any>)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : [group]) {
        if (typeof hook?.command !== 'string' || (hook.type && hook.type !== 'command')) continue;
        (out[event] ||= []).push({ matcher: group.matcher || undefined, command: hook.command, timeout: Number(hook.timeout) || undefined, plugin, from });
      }
    }
  }
  return out;
}

const inPlugin = (value: any, root: string): any =>
  typeof value === 'string' ? value.replaceAll('${CLAUDE_PLUGIN_ROOT}', root)
    : Array.isArray(value) ? value.map((entry) => inPlugin(entry, root))
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, inPlugin(entry, root)]))
        : value;

/** Hooks and MCP servers a plugin folder brings. */
export function pluginExtras(root: string): Pick<Extras, 'hooks' | 'mcpServers'> {
  const servers = readJson(path.join(root, '.mcp.json'));
  return {
    hooks: normalizeHooks(readJson(path.join(root, 'hooks', 'hooks.json'))?.hooks, root),
    mcpServers: inPlugin(servers?.mcpServers || servers || {}, root.replace(/\\/g, '/')),
  };
}

// control characters could hide part of a command from the person deciding
const visible = (text: string): string => text.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '�');

/** One line per thing that would run, for the question before it may. */
export const describeExtras = ({ hooks, mcpServers }: Pick<Extras, 'hooks' | 'mcpServers'>): string[] => [
  ...Object.entries(hooks).flatMap(([event, entries]) => entries.map((entry) => `runs on ${event}${entry.matcher ? ` (${entry.matcher})` : ''}: ${entry.command}`)),
  ...Object.entries(mcpServers).map(([name, config]) => {
    const headers = Object.entries(config.headers || {}).map(([key, value]) => `${key}: ${value}`).join(', ');
    const env = Object.entries(config.env || {}).map(([key, value]) => `${key}=${value}`).join(' ');
    return `MCP server ${name}: ${config.url || [env, config.command, ...(config.args || [])].filter(Boolean).join(' ')}${headers ? ` (sends ${headers})` : ''}`;
  }),
].map(visible);

/* ------------------------------------------------------------ project */

/** <project>/.ardan/settings.json and <project>/.mcp.json. */
export function projectBundle(workdir: string): Bundle {
  const settings = readJson(path.join(workdir, '.ardan', 'settings.json')) || {};
  const id = path.resolve(workdir);
  return {
    id,
    label: 'this project',
    whole: false,
    hooks: normalizeHooks(settings.hooks, undefined, id),
    mcpServers: { ...readJson(path.join(workdir, '.mcp.json'))?.mcpServers, ...settings.mcpServers },
    permissionRules: settings.permissionRules || {},
  };
}

/** What it asks for beyond what is always safe (deny rules). */
export const requestsOf = (extras: Extras): string[] => [
  ...describeExtras(extras),
  ...(extras.permissionRules.allow || []).map((rule) => visible(`allows without asking: ${rule}`)),
];

const trustFile = (): string => path.join(configDir(), 'trusted.json');
const readTrust = (): Record<string, string> => readJson(trustFile()) || {};

/** The files a command line names, and package.json for the scripts in it. */
function namedFiles(bundle: Bundle): string[] {
  const commands = [
    ...Object.values(bundle.hooks).flat().map((hook) => hook.command),
    ...Object.values(bundle.mcpServers).flatMap((server) => [server.command || '', ...(server.args || [])]),
  ];
  const words = commands.flatMap((command) => [command, ...command.split(/[\s"'=;&|()<>]+/)]).filter(Boolean);
  return [...new Set([...words, 'package.json'].map((word) => path.resolve(bundle.id, word)))].filter((file) => {
    const inside = path.relative(bundle.id, file);
    return inside && !inside.startsWith('..') && !path.isAbsolute(inside) && fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  });
}

/**
 * Changes when what would run changes: the commands, and the scripts they start.
 * shortcut: a project script that loads other files is not followed; hash the
 * whole project if that ever matters more than being asked after every edit.
 */
export function fingerprint(bundle: Bundle): string {
  const files = bundle.whole
    ? (fs.readdirSync(bundle.id, { recursive: true }) as string[]).map((name) => path.join(bundle.id, name)).filter((file) => path.basename(file) !== '.ardan-plugin.json' && fs.statSync(file).isFile())
    : namedFiles(bundle);
  const hash = crypto.createHash('sha256').update(JSON.stringify([bundle.hooks, bundle.mcpServers, bundle.permissionRules]));
  for (const file of files.sort()) hash.update(`\0${file}\0`).update(fs.readFileSync(file));
  return hash.digest('hex');
}

export const isTrusted = (bundle: Bundle): boolean => readTrust()[bundle.id] === fingerprint(bundle);
/** Remember (or forget) the user's yes, for exactly what is there now. */
export function setTrust(bundle: Bundle, trusted: boolean): void {
  const { [bundle.id]: _old, ...others } = readTrust();
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(trustFile(), JSON.stringify(trusted ? { ...others, [bundle.id]: fingerprint(bundle) } : others, null, 2));
}

/** The environment without keys and passwords, for programs the user did not set up. */
export const withoutSecrets = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !/KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH/i.test(name)));

/* ------------------------------------------------------------- memory */

const MEMORY_NAMES = ['ARDAN.md', 'AGENTS.md', 'CLAUDE.md'];
const MAX_MEMORY = 24_000;

export const memoryFile = (dir: string): string | undefined =>
  MEMORY_NAMES.map((name) => path.join(dir, name)).find((file) => fs.existsSync(file));
export const userMemoryFile = (): string => path.join(configDir(), 'ARDAN.md');

/** A line that is just `@path` is replaced by that file. `within` keeps a repository from pulling in files from elsewhere. */
function withImports(file: string, within: string | undefined, depth = 0): string {
  return fs.readFileSync(file, 'utf8').replace(/^@(\S+)[ \t]*\r?$/gm, (line, target: string) => {
    try {
      const wanted = fs.realpathSync(path.resolve(path.dirname(file), target));
      if (within) {
        const inside = path.relative(fs.realpathSync(within), wanted);
        if (inside.startsWith('..') || path.isAbsolute(inside)) return `${line} [not read: outside the project]`;
      }
      return depth < 4 && fs.statSync(wanted).isFile() ? withImports(wanted, within, depth + 1) : line;
    } catch {
      return line;
    }
  });
}

/** The user's own notes, then the repository's from its top folder down to `workdir`. */
export function readMemory(workdir: string): string | undefined {
  const folders = [path.resolve(workdir)];
  while (!fs.existsSync(path.join(folders[0], '.git')) && path.dirname(folders[0]) !== folders[0]) folders.unshift(path.dirname(folders[0]));
  // not in a repository: only the folder itself
  const chain = fs.existsSync(path.join(folders[0], '.git')) ? folders : [path.resolve(workdir)];
  const parts: string[] = [];
  if (fs.existsSync(userMemoryFile())) parts.push(`[the user's own notes, for every project]\n${withImports(userMemoryFile(), undefined)}`);
  for (const dir of chain) {
    const file = memoryFile(dir);
    if (file) parts.push(`[${path.relative(workdir, file).replace(/\\/g, '/')}]\n${withImports(file, chain[0])}`);
  }
  const text = parts.join('\n\n');
  return text.length > MAX_MEMORY ? `${text.slice(0, MAX_MEMORY)}\n[cut here: the notes are longer than ${MAX_MEMORY} characters]` : text || undefined;
}
