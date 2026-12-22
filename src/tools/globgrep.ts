// Glob & Grep - dependency-free implementations.
import fs from 'node:fs';
import path from 'node:path';
import type { ToolContext, ToolDef } from '../types.ts';
import { WORKDIR_IGNORES } from '../types.ts';

/** Glob: **, *, ? and {a,b}; everything else is literal, so app/[id]/page.tsx works as written. */
export function globToRegExp(pattern: string): RegExp {
  let escaped = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          escaped += '(?:.*/)?'; // whole folders, or none
        } else escaped += '.*';
      } else {
        escaped += '[^/\\\\]*';
      }
    } else if (char === '?') {
      escaped += '[^/\\\\]';
    } else if (char === '{' && pattern.indexOf('}', i) > i) {
      const end = pattern.indexOf('}', i);
      const parts = pattern.slice(i + 1, end).split(',');
      escaped += `(?:${parts.map((part) => globToRegExp(part).source.slice(1, -1)).join('|')})`;
      i = end;
    } else {
      escaped += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${escaped}$`);
}

export function walk(root: string, onFile: (file: string) => void, maxTotal = 20_000): void {
  const stack = [root];
  let seen = 0;
  while (stack.length && seen < maxTotal) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= maxTotal) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (WORKDIR_IGNORES.has(entry.name) || (entry.name.startsWith('.') && entry.name !== '.github')) continue;
        stack.push(full);
      } else {
        seen++;
        onFile(full);
      }
    }
  }
}

function summary(output: string, ok: boolean, unit: string): string {
  const lines = output.split('\n').filter((line) => !line.startsWith('...') && line !== '--');
  if (!ok || output.startsWith('no matches')) return output;
  return `${lines.length} ${unit}${lines.length === 1 ? '' : 's'}: ${lines[0].trim().slice(0, 150)}`;
}

export function globTool(): ToolDef {
  return {
    name: 'Glob',
    description: 'Find files by name, e.g. "src/**/*.{ts,tsx}" or "*.py" (any folder). Skips node_modules, .git and build output.',
    permission: 'auto',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern.' },
        path: { type: 'string', description: 'Folder to search in (default: the whole project).' },
      },
      required: ['pattern'],
    },
    async run(args, ctx) {
      const pattern = String(args.pattern || '');
      if (!pattern) return { ok: false, output: 'pattern is required' };
      const base = path.resolve(ctx.workdir, String(args.path || '.'));
      if (!fs.existsSync(base)) return { ok: false, output: `no such folder: ${args.path}` };
      const matcher = globToRegExp(pattern.replace(/\\/g, '/').replace(/^\.\//, ''));
      const matches: string[] = [];
      walk(base, (file) => {
        const rel = path.relative(ctx.workdir, file).replace(/\\/g, '/');
        if (matcher.test(rel) || matcher.test(path.relative(base, file).replace(/\\/g, '/')) || matcher.test(path.basename(file))) {
          matches.push(rel);
        }
      });
      matches.sort();
      if (!matches.length) return { ok: true, output: `no matches for ${pattern}` };
      return {
        ok: true,
        output: matches.slice(0, 300).join('\n') + (matches.length > 300 ? `\n...(${matches.length} total; narrow the pattern)` : ''),
      };
    },
    renderCall(args) {
      return `Glob(${String(args.pattern || '')})`;
    },
    renderResult(outcome) {
      return { ok: outcome.ok, text: summary(outcome.output, outcome.ok, 'file') };
    },
  };
}

const MAX_MATCHES = 100;

export function grepTool(): ToolDef {
  return {
    name: 'Grep',
    description:
      'Search inside files with a regular expression. Returns file:line: text. The fastest way to find where something is defined or used; search before reading whole files.',
    permission: 'auto',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression, JavaScript syntax. Escape literal ( ) { } [ ] . characters.' },
        path: { type: 'string', description: 'Folder or file to search (default: the whole project).' },
        glob: { type: 'string', description: 'Only files matching this, e.g. "*.ts" or "src/**/*.{js,jsx}".' },
        context: { type: 'number', description: 'Lines to show before and after each match (default 0).' },
        files_only: { type: 'boolean', description: 'List only the names of matching files.' },
        ignore_case: { type: 'boolean', description: 'Ignore upper and lower case (default false).' },
      },
      required: ['pattern'],
    },
    async run(args, ctx) {
      const pattern = String(args.pattern || '');
      if (!pattern) return { ok: false, output: 'pattern is required' };
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, args.ignore_case ? 'i' : '');
      } catch (error) {
        return { ok: false, output: `bad regex: ${(error as Error).message}` };
      }
      const base = args.path ? path.resolve(ctx.workdir, String(args.path)) : ctx.workdir;
      const only = args.glob ? globToRegExp(String(args.glob).replace(/\\/g, '/')) : undefined;
      const context = args.files_only ? 0 : Math.min(10, Math.max(0, Number(args.context) || 0));
      const results: string[] = [];
      let found = 0;

      const searchFile = (file: string): void => {
        if (found >= MAX_MATCHES) return;
        const rel = path.relative(ctx.workdir, file).replace(/\\/g, '/');
        if (only && !only.test(rel) && !only.test(path.basename(file))) return;
        let content: Buffer;
        try {
          if (fs.statSync(file).size > 1024 * 1024) return;
          content = fs.readFileSync(file);
        } catch {
          return;
        }
        if (content.subarray(0, 8192).includes(0)) return;
        const text = content.toString('utf8');
        const lines = text.split('\n');
        let shown = 0; // lines of this file already in the results
        for (let index = 0; index < lines.length && found < MAX_MATCHES; index++) {
          if (!regex.test(lines[index])) continue;
          found++;
          if (args.files_only) return void results.push(rel);
          const from = Math.max(shown, index - context);
          if (context && results.length && from > shown) results.push('--');
          for (let at = from; at <= Math.min(lines.length - 1, index + context); at++) {
            // indentation stays: the text may be copied into an Edit
            results.push(`${rel}:${at + 1}: ${lines[at].trimEnd().slice(0, 240)}`);
            shown = at + 1;
          }
        }
      };
      const stat = fs.statSync(base, { throwIfNoEntry: false });
      if (!stat) return { ok: false, output: `no such path: ${args.path}` };
      if (stat.isFile()) searchFile(base);
      else walk(base, searchFile);
      if (!results.length) return { ok: true, output: `no matches for /${pattern}/ in ${args.path || '.'}` };
      return {
        ok: true,
        output: results.join('\n') + (found === MAX_MATCHES ? `\n... (first ${MAX_MATCHES} matches; narrow it with path, glob or files_only)` : ''),
      };
    },
    renderCall(args) {
      return `Grep(${String(args.path || '.')}, /${String(args.pattern || '').slice(0, 60)}/)`;
    },
    renderResult(outcome) {
      return { ok: outcome.ok, text: summary(outcome.output, outcome.ok, 'line') };
    },
  };
}
