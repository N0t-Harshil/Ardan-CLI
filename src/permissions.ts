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

/** Lines describing exactly what is about to happen: a diff, or the full command. */
export function previewCall(tool: ToolDef, args: Record<string, unknown>, workdir: string): string[] {
  let lines: string[] = [];
  if (tool.name === 'Edit') {
    lines = diffLines(text(args.old_string), text(args.new_string));
  } else if (tool.name === 'Write') {
    let before = '';
    try {
      before = fs.readFileSync(path.resolve(workdir, text(args.file_path)), 'utf8');
    } catch {
      /* new file */
    }
    lines = diffLines(before, text(args.content));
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

/** One hunk: what is left after removing the common start and end. */
function diffLines(before: string, after: string): string[] {
  const a = before ? before.split(/\r?\n/) : [];
  const b = after ? after.split(/\r?\n/) : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return [
    ...a.slice(start, a.length - end).map((line) => `- ${line}`),
    ...b.slice(start, b.length - end).map((line) => `+ ${line}`),
  ];
}
