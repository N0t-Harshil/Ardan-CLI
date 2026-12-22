// What a permission prompt shows, and the allow/deny rules from settings.json:
//   "permissionRules": { "allow": ["Bash(npm test)", "Bash(git log *)"], "deny": ["Read(.env*)"] }
import fs from 'node:fs';
import path from 'node:path';
import type { Settings, ToolDef } from './types.ts';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The part of a call that rules match on: a command, a workdir-relative path or a URL. */
function subject(args: Record<string, unknown>, workdir: string): { value: string; isPath: boolean } {
  const file = text(args.file_path) || text(args.notebook_path) || text(args.path) || text(args.directory);
  if (file) return { value: path.relative(workdir, path.resolve(workdir, file)).replace(/\\/g, '/'), isPath: true };
  return { value: (text(args.command) || text(args.code) || text(args.url)).trim(), isPath: false };
}

function ruleMatches(rule: string, tool: string, value: string, ignoreCase: boolean): boolean {
  const parsed = /^([\w*-]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!parsed) return false;
  const wildcard = (pattern: string) =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`, ignoreCase ? 'is' : 's');
  return wildcard(parsed[1]).test(tool) && (parsed[2] === undefined || wildcard(parsed[2]).test(value));
}

/** Deny beats allow. undefined = no rule applies, ask as usual. */
export function checkRules(
  rules: Settings['permissionRules'],
  tool: ToolDef,
  args: Record<string, unknown>,
  workdir: string,
): 'allow' | 'deny' | undefined {
  const { value, isPath } = subject(args, workdir);
  // `Read(.env*)` should also stop sub/dir/.env, and each part of `a && b` counts
  const candidates = [value, ...(isPath ? [path.posix.basename(value)] : value.split(/&&|\|\||[;|&\n]/).map((part) => part.trim()))];
  for (const rule of rules?.deny || []) {
    if (candidates.some((candidate) => ruleMatches(rule, tool.name, candidate, true))) return 'deny';
  }
  for (const rule of rules?.allow || []) {
    if (!ruleMatches(rule, tool.name, value, false)) continue;
    // `Bash(git log *)` must not approve `git log & del *`, nor `Write(src/*)` a path outside
    const exact = rule.trim() === `${tool.name}(${value})`;
    if (!isPath && tool.permission === 'bash' && !exact && /[;&|<>`$()%^\r\n]/.test(value)) continue;
    if (isPath && (value.startsWith('..') || path.isAbsolute(value))) continue;
    return 'allow';
  }
  return undefined;
}

const MAX_LINES = 40;
const CONTEXT_LINES = 2;
const unixLines = (value: string): string => value.replace(/\r\n/g, '\n');

/** Lines describing exactly what is about to happen: a diff, or the full command. */
export function previewCall(tool: ToolDef, args: Record<string, unknown>, workdir: string): string[] {
  let lines: string[] = [];
  if (tool.name === 'Edit' || tool.name === 'Write') {
    let before = '';
    try {
      before = unixLines(fs.readFileSync(path.resolve(workdir, text(args.file_path)), 'utf8'));
    } catch {
      /* new file */
    }
    const [from, to] = [unixLines(text(args.old_string)), unixLines(text(args.new_string))];
    if (tool.name === 'Write') lines = diffLines(before, unixLines(text(args.content)));
    else if (from && !args.replace_all && before.includes(from)) lines = diffLines(before, before.replace(from, () => to));
    else lines = diffLines(from, to).map((line) => line.replace(/^ *\d+ /, '')); // position unknown, or many
  } else {
    const source = text(args.command) || text(args.code);
    // the one-line summary is clipped; never ask to approve text the user cannot see
    return source.length > 70 || source.includes('\n') ? printable(source).split('\n') : [];
  }
  const shown = lines.slice(0, MAX_LINES).map(printable);
  if (lines.length > MAX_LINES) shown.push(`... ${lines.length - MAX_LINES} more changed lines`);
  return shown;
}

/** Escape codes in model output could hide or rewrite what the prompt shows. */
const printable = (value: string): string =>
  value.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '�');

/** One hunk, as `12 - old`, `12 + new` and `13   unchanged` lines around it. */
function diffLines(before: string, after: string): string[] {
  const a = before ? before.split(/\r?\n/) : [];
  const b = after ? after.split(/\r?\n/) : [];
  // the newline that ends a file is not a line of its own
  if (b.at(-1) === '' && (!a.length || a.at(-1) === '')) {
    a.pop();
    b.pop();
  }
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  if (start === a.length && start === b.length) return [];
  const digits = String(Math.max(a.length, b.length)).length;
  const rows = (source: string[], from: number, to: number, mark: string) =>
    source.slice(from, to).map((line, index) => `${String(from + index + 1).padStart(digits)} ${mark} ${line}`);
  const tail = b.length - end;
  return [
    ...rows(a, Math.max(0, start - CONTEXT_LINES), start, ' '),
    ...rows(a, start, a.length - end, '-'),
    ...rows(b, start, tail, '+'),
    ...rows(b, tail, Math.min(b.length, tail + CONTEXT_LINES), ' '),
  ];
}
