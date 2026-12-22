// File tools: Read / Write / Edit / ListDir (relative to the workdir).
import fs from 'node:fs';
import path from 'node:path';
import type { ToolContext, ToolDef } from '../types.ts';
import { walk } from './globgrep.ts';

const MAX_LINE = 2000;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_CHARS = 28_000; // the agent loop clips tool output at 30k

function resolveInWorkdir(ctx: ToolContext, raw: string): string {
  const p = String(raw || '');
  if (!p) return p;
  return path.isAbsolute(p) ? path.resolve(p) : path.resolve(ctx.workdir, p);
}

export interface FileCheckpoint {
  /** User-turn index the edit happened in (0 = session start). */
  turn: number;
  file: string;
  /** Content BEFORE the edit (null = the file did not exist). */
  content: string | null;
}

/** Record pre-edit content per file per turn (for /rewind files). */
export function captureFileHistory(ctx: ToolContext, file: string): void {
  const registry = (ctx.state.get('fileHistory') as FileCheckpoint[]) ||
    ctx.state.set('fileHistory', [] as FileCheckpoint[]).get('fileHistory');
  const history = registry as FileCheckpoint[];
  const turn = Number(ctx.state.get('turnIndex') || 0);
  // the first capture in a turn is the state to rewind to
  if (history.some((entry) => entry.file === file && entry.turn === turn)) return;
  let content: string | null = null; // null = did not exist before
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // unreadable is not missing: rewinding must never delete such a file
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  history.push({ turn, file, content });
}

function applyRestore(
  ctx: ToolContext,
  targets: Map<string, string | null>,
): string[] {
  if (!targets.size) return [];
  const restored: string[] = [];
  for (const [file, content] of targets) {
    try {
      if (content === null) {
        fs.rmSync(file, { force: true });
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
      }
      restored.push(path.relative(ctx.workdir, file) || file);
    } catch {
      /* best-effort */
    }
  }
  return restored;
}

/** Restore every tracked file to its earliest recorded (session-start) state. */
export function restoreFileHistory(ctx: ToolContext): string[] {
  const history = (ctx.state.get('fileHistory') as FileCheckpoint[] | undefined) || [];
  const earliest = new Map<string, string | null>();
  for (const entry of history) {
    if (!earliest.has(entry.file)) earliest.set(entry.file, entry.content);
  }
  return applyRestore(ctx, earliest);
}

/**
 * Restore files touched in turns > maxTurn to their state at the start of the
 * first turn being rolled back (state as of the end of turn maxTurn).
 */
export function restoreFileHistoryAt(ctx: ToolContext, maxTurn: number): string[] {
  const history = (ctx.state.get('fileHistory') as FileCheckpoint[] | undefined) || [];
  const firstAfter = new Map<string, string | null>();
  for (const entry of history) {
    if (entry.turn <= maxTurn) continue;
    if (!firstAfter.has(entry.file)) firstAfter.set(entry.file, entry.content);
  }
  return applyRestore(ctx, firstAfter);
}

/** Errors a model can act on: what is wrong and where the file may be instead. */
function explain(error: unknown, ctx: ToolContext, file: string): string {
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === 'EISDIR') return `${file} is a folder; use ListDir or Glob`;
  if (code !== 'ENOENT') return message;
  const similar: string[] = [];
  const name = path.basename(file).toLowerCase();
  walk(ctx.workdir, (found) => {
    if (path.basename(found).toLowerCase() === name) similar.push(path.relative(ctx.workdir, found).replace(/\\/g, '/'));
  });
  return `no such file: ${file}${similar.length ? `. Did you mean ${similar.slice(0, 5).join(' or ')}?` : '. Use Glob to find it'}`;
}

/** Lines `from`..`to` (1-based) the way Read shows them. */
const numberedLines = (lines: string[], from: number, to: number): string[] =>
  lines.slice(from - 1, to).map((line, index) => {
    const text = line.replace(/\r$/, '');
    return `${String(from + index).padStart(6)}→${text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text}`;
  });

export function readTool(): ToolDef {
  return {
    name: 'Read',
    description:
      'Read a text file, with line numbers. Read a file before you edit it. Long files come in parts: the last line says which offset to continue from. Read several files at once by making several calls in one reply.',
    permission: 'auto',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file (absolute or relative to cwd).' },
        offset: { type: 'number', description: 'Line to start from (default 1).' },
        limit: { type: 'number', description: 'Number of lines (default: as many as fit).' },
      },
      required: ['file_path'],
    },
    async run(args, ctx) {
      const file = resolveInWorkdir(ctx, String(args.file_path || ''));
      if (!args.file_path) return { ok: false, output: 'file_path is required' };
      try {
        const stat = fs.statSync(file);
        if (stat.size > MAX_BYTES) {
          return { ok: false, output: `file too large (${stat.size} bytes > ${MAX_BYTES})` };
        }
        const content = fs.readFileSync(file);
        if (content.subarray(0, 8192).includes(0)) return { ok: false, output: `${file} is not a text file` };
        const lines = content.toString('utf8').split('\n');
        const offset = Math.max(1, Math.floor(Number(args.offset)) || 1);
        if (offset > lines.length) return { ok: false, output: `the file has only ${lines.length} lines` };
        const shown = numberedLines(lines, offset, offset - 1 + (Number(args.limit) || Infinity));
        let size = 0;
        const fit = shown.findIndex((line) => (size += line.length + 1) > MAX_CHARS);
        if (fit !== -1) shown.length = Math.max(1, fit);
        const last = offset + shown.length - 1;
        const header = `${path.relative(ctx.workdir, file)} (${lines.length} lines)`;
        const more = last < lines.length ? `\n[lines ${offset}-${last} of ${lines.length}; continue with offset=${last + 1}]` : '';
        return { ok: true, output: `${header}\n${content.length ? shown.join('\n') : '(empty file)'}${more}` };
      } catch (error) {
        return { ok: false, output: explain(error, ctx, file) };
      }
    },
    renderCall(args) {
      return `Read(${String(args.file_path || '')})`;
    },
    renderResult(outcome) {
      return { ok: outcome.ok, text: outcome.ok ? outcome.output.split('\n')[0] : outcome.output.slice(0, 200) };
    },
  };
}

/**
 * Models often get only the whitespace wrong, or copy Read's line numbers.
 * If the lines occur exactly once apart from that, apply the change there and
 * keep the file's own indentation.
 */
function looseEdit(before: string, oldText: string, newText: string): string | undefined {
  const unnumbered = (text: string): string[] => {
    const lines = text.replace(/\r/g, '').split('\n');
    return lines.every((line) => !line.trim() || /^\s*\d+→/.test(line)) ? lines.map((line) => line.replace(/^\s*\d+→/, '')) : lines;
  };
  const want = unnumbered(oldText);
  const put = newText ? unnumbered(newText) : [];
  if (want.length > 1 && want.at(-1) === '') {
    want.pop();
    if (put.at(-1) === '') put.pop();
  }
  if (!want.some((line) => line.trim())) return undefined;
  const have = before.split('\n');
  const places = have.flatMap((_, at) => (want.every((line, k) => have[at + k]?.trim() === line.trim()) ? [at] : []));
  if (places.length !== 1) return undefined;
  const [at] = places;

  const indent = (line: string): string => /^[ \t]*/.exec(line)![0];
  const first = want.findIndex((line) => line.trim());
  const [theirs, ours] = [indent(have[at + first]), indent(want[first])];
  let shift: (line: string) => string | undefined;
  if (theirs.endsWith(ours)) {
    const extra = theirs.slice(0, theirs.length - ours.length);
    shift = (line) => extra + line;
  } else if (ours.endsWith(theirs)) {
    const extra = ours.slice(0, ours.length - theirs.length);
    shift = (line) => (line.startsWith(extra) ? line.slice(extra.length) : undefined);
  } else return undefined;
  // the same shift must explain every line, or the new text would end up at the wrong depth
  if (!want.every((line, k) => !line.trim() || indent(shift(line) ?? '\0') === indent(have[at + k]))) return undefined;
  const moved = put.map((line) => (line.trim() ? shift(line) : line));
  if (moved.includes(undefined)) return undefined;
  const cr = have[at].endsWith('\r') ? '\r' : '';
  have.splice(at, want.length, ...moved.map((line) => line + cr));
  return have.join('\n');
}

/** The part of the file that looks most like what the model was searching for. */
function closest(before: string, oldText: string): string {
  const lines = before.split('\n');
  const wanted = oldText.split('\n').map((line) => line.replace(/^\s*\d+→/, '').trim()).filter((line) => line.length > 3);
  const at = lines.findIndex((line) => wanted.includes(line.trim()));
  if (at === -1) return ' Read the file to get the exact text.';
  return ` The closest place in the file now:\n${numberedLines(lines, Math.max(1, at - 2), at + 1 + wanted.length + 3).join('\n')}`;
}

/** The new state around a change, so the model need not read the file again. */
function around(before: string, after: string): string {
  const [a, b] = [before.split('\n'), after.split('\n')];
  let start = 0;
  while (start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [from, to] = [Math.max(1, start - 1), Math.min(b.length, b.length - end + 2)];
  return to - from > 60 ? '' : `\n${numberedLines(b, from, to).join('\n')}`;
}

export function writeTool(): ToolDef {
  return {
    name: 'Write',
    description: 'Create a file, or replace all of its content. To change part of an existing file use Edit. Folders are created as needed.',
    permission: 'write',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file.' },
        content: { type: 'string', description: 'Full file content.' },
      },
      required: ['file_path', 'content'],
    },
    async run(args, ctx) {
      const file = resolveInWorkdir(ctx, String(args.file_path || ''));
      if (!args.file_path) return { ok: false, output: 'file_path is required' };
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        captureFileHistory(ctx, file);
        let summary = '';
        if (fs.existsSync(file)) {
          const before = fs.readFileSync(file, 'utf8').length;
          summary = `overwrote ${file} (${before} → ${String(args.content || '').length} chars)`;
        } else {
          summary = `created ${file} (${String(args.content || '').length} chars)`;
        }
        fs.writeFileSync(file, String(args.content ?? ''), 'utf8');
        return { ok: true, output: summary };
      } catch (error) {
        return { ok: false, output: explain(error, ctx, file) };
      }
    },
    renderCall(args) {
      return `Write(${String(args.file_path || '')})`;
    },
    renderResult(outcome) {
      return { ok: outcome.ok, text: outcome.output };
    },
  };
}

export function editTool(): ToolDef {
  return {
    name: 'Edit',
    description:
      'Change part of a file: replaces old_string with new_string. Read the file first and copy old_string exactly, without the line numbers, with enough lines around it to occur only once. Returns the changed lines, so there is no need to read the file again.',
    permission: 'write',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file.' },
        old_string: { type: 'string', description: 'Exact text to find, indentation included.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    async run(args, ctx) {
      const file = resolveInWorkdir(ctx, String(args.file_path || ''));
      if (!args.file_path || typeof args.old_string !== 'string') {
        return { ok: false, output: 'file_path, old_string and new_string are required' };
      }
      if (args.old_string === args.new_string) {
        return { ok: false, output: 'old_string and new_string are identical' };
      }
      // an empty search text matches between all characters
      if (!args.old_string) return { ok: false, output: 'old_string is empty; use Write to create a file or replace all of it' };
      try {
        const before = fs.readFileSync(file, 'utf8');
        let oldString = String(args.old_string);
        let newString = String(args.new_string ?? '');
        // models write \n; match files that use Windows line endings
        if (!before.includes(oldString) && before.includes('\r\n')) {
          const crlf = (text: string) => text.replace(/\r?\n/g, '\r\n');
          if (before.includes(crlf(oldString))) {
            oldString = crlf(oldString);
            newString = crlf(newString);
          }
        }
        if (!before.includes(oldString)) {
          const fixed = args.replace_all ? undefined : looseEdit(before, oldString, newString);
          if (fixed === undefined) return { ok: false, output: `old_string is not in ${file}.${closest(before, oldString)}` };
          captureFileHistory(ctx, file);
          fs.writeFileSync(file, fixed, 'utf8');
          return { ok: true, output: `edited ${file} (matched apart from whitespace)${around(before, fixed)}` };
        }
        const count = before.split(oldString).length - 1;
        if (count > 1 && !args.replace_all) {
          return {
            ok: false,
            output: `old_string appears ${count} times; either add surrounding context to make it unique or set replace_all=true`,
          };
        }
        const after = args.replace_all ? before.split(oldString).join(newString) : before.replace(oldString, () => newString);
        captureFileHistory(ctx, file);
        fs.writeFileSync(file, after, 'utf8');
        return { ok: true, output: `edited ${file} (replaced ${args.replace_all ? count : 1} occurrence(s))${around(before, after)}` };
      } catch (error) {
        return { ok: false, output: explain(error, ctx, file) };
      }
    },
    renderCall(args) {
      return `Edit(${String(args.file_path || '')})`;
    },
    renderResult(outcome) {
      return { ok: outcome.ok, text: outcome.output.split('\n')[0] };
    },
  };
}

export function listDirTool(): ToolDef {
  return {
    name: 'ListDir',
    description: 'List one folder, with file sizes. Use Glob to find files by name and RepoMap for an overview.',
    permission: 'auto',
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Directory path (default: cwd).' },
      },
      required: [],
    },
    async run(args, ctx) {
      const dir = args.directory ? resolveInWorkdir(ctx, String(args.directory)) : ctx.workdir;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const lines = entries
          .slice(0, 500)
          .map((entry) => {
            if (entry.isDirectory()) return `${entry.name}/`;
            try {
              const size = fs.statSync(path.join(dir, entry.name)).size;
              return `${entry.name} (${size}b)`;
            } catch {
              return entry.name;
            }
          })
          .sort((a, b) => (b.endsWith('/') ? 1 : 0) - (a.endsWith('/') ? 1 : 0));
        return { ok: true, output: `${dir}\n${lines.join('\n')}` || 'empty' };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
    renderCall(args) {
      return `ListDir(${String(args.directory || '.')})`;
    },
    renderResult(outcome) {
      return { ok: outcome.ok, text: `listed ${outcome.output.split('\n').length - 1} entries` };
    },
  };
}
