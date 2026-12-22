// Plugin discovery: frontmatter loader, custom slash commands, subagents,
// skills - the openclaude conventions:
//   .ardan/commands/*.md   (project + ~/.ardan/commands)
//   .ardan/agents/*.md
//   <skill-dir>/SKILL.md   (.ardan/skills/*, ~/.ardan/skills/*)
// Installed plugins (~/.ardan/plugins/<name>/{commands,agents,skills,...}) load
// first, then user files, then project files; later ones win a name collision.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { configDir } from '../session.ts';

/** Folders to read `kind` from, lowest precedence first. */
function sourceDirs(workdir: string, kind: string): string[] {
  const root = path.join(configDir(), 'plugins');
  let plugins: string[] = [];
  try {
    plugins = fs.readdirSync(root).filter((name) => !name.startsWith('.')).sort();
  } catch {
    /* none installed */
  }
  return [
    ...plugins.map((name) => path.join(root, name, kind)),
    path.join(configDir(), kind),
    path.join(workdir, '.ardan', kind),
  ];
}

export interface Frontmatter {
  data: Record<string, string>;
  body: string;
}

/** Parse an optional '--- ... ---' YAML-lite frontmatter block. */
export function parseFrontmatter(markdown: string): Frontmatter {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---')) {
    return { data: {}, body: normalized };
  }
  const end = normalized.indexOf('\n---', 3);
  if (end === -1) return { data: {}, body: normalized };
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^\n+/, '');
  const data: Record<string, string> = {};
  let key = '';
  for (const line of header.split('\n')) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (match) {
      key = match[1].toLowerCase();
      const value = match[2].trim();
      const quoted = /^(["'])(.*)\1$/.exec(value) || /^(\[)(.*)\]$/.exec(value);
      data[key] = /^[>|][+-]?$/.test(value) ? '' : quoted ? quoted[2] : value; // > and | start a block
    } else if (key && /^\s+\S/.test(line)) {
      // block text, or a "- item" list, which becomes comma separated
      const item = /^\s*-\s+(.*)$/.exec(line);
      data[key] += (data[key] ? (item ? ', ' : ' ') : '') + (item ? item[1] : line).trim();
    }
  }
  return { data, body };
}

export function substituteArguments(body: string, argText: string): string {
  const parts = argText.split(/\s+/).filter(Boolean);
  return body
    .replace(/\$ARGUMENTS\b/g, argText)
    .replace(/\$(\d+)/g, (_all, n: string) => (n === '0' ? argText : parts[Number(n) - 1] ?? ''));
}

/* ---------------------------------------------------------- commands */

export interface CustomCommand {
  name: string;
  description: string;
  prompt: string;
  file: string;
}

export function loadCommands(workdir: string): CustomCommand[] {
  const byName = new Map<string, CustomCommand>();
  for (const dir of sourceDirs(workdir, 'commands')) {
    for (const entry of listMarkdown(dir)) {
      try {
        const raw = fs.readFileSync(entry, 'utf8');
        const { data, body } = parseFrontmatter(raw);
        const name = path.basename(entry, '.md').toLowerCase();
        byName.set(name, {
          name,
          description: data.description || `custom command (${entry})`,
          prompt: body,
          file: entry,
        });
      } catch {
        /* unreadable - skipped */
      }
    }
  }
  return [...byName.values()];
}

/**
 * Build the prompt for one use of a custom command: fill in arguments and
 * replace embedded commands with their output. Runs only when the user
 * invokes the command, and only what `allow` approves: these files come with
 * the repository, so loading them must never execute anything.
 */
export async function renderCommand(
  body: string,
  argText: string,
  cwd: string,
  allow: (command: string) => Promise<boolean>,
): Promise<string> {
  const run = async (command: string): Promise<string> => {
    if (!(await allow(command))) return `[command not run, permission denied: ${command}]`;
    try {
      return execSync(command, {
        cwd,
        shell: process.platform === 'win32' ? 'cmd.exe' : 'bash',
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch (error) {
      return `[command failed: ${(error as Error).message.slice(0, 120)}]`;
    }
  };
  // "! cmd" on its own line, or !`cmd` anywhere. Arguments are filled in only
  // outside commands, so typed text never reaches the shell.
  let out = '';
  let last = 0;
  for (const match of body.matchAll(/^! (.+)$|!`([^`\n]+)`/gm)) {
    out += substituteArguments(body.slice(last, match.index), argText);
    out += await run((match[1] || match[2]).trim());
    last = match.index + match[0].length;
  }
  return out + substituteArguments(body.slice(last), argText);
}

export function listMarkdown(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------ output styles */

export interface OutputStyle {
  name: string;
  description: string;
  body: string;
  keepCodingInstructions: boolean;
}

export function loadOutputStyles(workdir: string): OutputStyle[] {
  const byName = new Map<string, OutputStyle>();
  for (const dir of sourceDirs(workdir, 'output-styles')) {
    for (const entry of listMarkdown(dir)) {
      try {
        const { data, body } = parseFrontmatter(fs.readFileSync(entry, 'utf8'));
        const name = (data.name || path.basename(entry, '.md')).toLowerCase();
        byName.set(name, {
          name,
          description: data.description || `output style (${entry})`,
          body: body.trim(),
          keepCodingInstructions: (data['keep-coding-instructions'] || 'true').toLowerCase() !== 'false',
        });
      } catch {
        /* unreadable - skipped */
      }
    }
  }
  return [...byName.values()];
}

/* ----------------------------------------------------------- agents */

export interface AgentDef {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  maxTurns?: number;
  permissionMode?: 'default' | 'bypassPermissions';
  prompt: string;
}

export function loadAgents(workdir: string): AgentDef[] {
  const byName = new Map<string, AgentDef>();
  for (const dir of sourceDirs(workdir, 'agents')) {
    for (const entry of listMarkdown(dir)) {
      try {
        const { data, body } = parseFrontmatter(fs.readFileSync(entry, 'utf8'));
        const name = (data.name || path.basename(entry, '.md')).toLowerCase();
        const toolsField = data.tools?.split(',').map((t) => t.trim()).filter(Boolean);
        byName.set(name, {
          name,
          description: data.description || `custom subagent (${name})`,
          tools: toolsField && toolsField.length ? toolsField : undefined,
          // published agents name Claude tiers; those mean nothing to other providers
          model: data.model && !['inherit', 'sonnet', 'opus', 'haiku'].includes(data.model) ? data.model : undefined,
          maxTurns: data.maxturns ? Number(data.maxturns) : undefined,
          permissionMode: data.permissionmode === 'bypassPermissions' ? 'bypassPermissions' : 'default',
          prompt: body.trim(),
        });
      } catch {
        /* unreadable - skipped */
      }
    }
  }
  return [...byName.values()];
}

/* ----------------------------------------------------------- skills */

export interface SkillDef {
  name: string;
  description: string;
  file: string;
  dir: string;
  allowedTools: string[];
  userInvocable: boolean;
}

export function loadSkills(workdir: string): SkillDef[] {
  const byName = new Map<string, SkillDef>();
  for (const root of sourceDirs(workdir, 'skills')) {
    // a plugin may itself be one skill: plugins/<name>/SKILL.md
    const dirs = path.dirname(path.dirname(root)) === path.join(configDir(), 'plugins') ? [path.dirname(root)] : [];
    try {
      dirs.push(...fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(root, e.name)));
    } catch {
      /* no skills folder */
    }
    for (const dir of dirs) {
      const skillFile = path.join(dir, 'SKILL.md');
      try {
        const { data } = parseFrontmatter(fs.readFileSync(skillFile, 'utf8'));
        const name = (data.name || path.basename(dir)).toLowerCase();
        byName.set(name, {
          name,
          description: data.description || data.when_to_use || `(no description) ${skillFile}`,
          file: skillFile,
          dir,
          allowedTools: (data['allowed-tools'] || '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
          userInvocable: (data['user-invocable'] || 'true').toLowerCase() !== 'false',
        });
      } catch {
        /* no SKILL.md in dir - skipped */
      }
    }
  }
  return [...byName.values()];
}
