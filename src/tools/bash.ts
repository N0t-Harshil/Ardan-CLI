// Bash tool - shell passthrough with timeout, safe piping and
// auto-backgrounding. openclaude-style task framework: a still-running
// foreground command migrates into the background registry after a short
// budget; run_in_background registers immediately; TaskOutput/TaskStop and
// the Monitor tool build on the same registry.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolContext, ToolDef, ToolOutcome } from '../types.ts';

const MAX_OUTPUT = 10_000;

/** Foreground commands still running after this long move to the background. */
export const AUTO_BG_SECONDS = 15;

export interface BgTask {
  id: string;
  command: string;
  child: ReturnType<typeof spawn>;
  stdout: string;
  stderr: string;
  done: boolean;
  code: number | null;
  started: number;
  /** Monitor tasks stream new stdout to the REPL poller while running. */
  monitor?: boolean;
  /** stdout length already reported for monitored tasks. */
  reported?: number;
  /** Set when a foreground command was auto-migrated to the background. */
  migrated?: boolean;
}

export function bgRegistry(ctx: ToolContext): Map<string, BgTask> {
  const existing = ctx.state.get('bgTasks') as Map<string, BgTask> | undefined;
  if (existing) return existing;
  const created = new Map<string, BgTask>();
  ctx.state.set('bgTasks', created);
  return created;
}

export function nextBgId(tasks: Map<string, BgTask>): string {
  let max = 0;
  for (const id of tasks.keys()) {
    const numeric = Number(id.replace(/^b/, ''));
    if (Number.isFinite(numeric)) max = Math.max(max, numeric);
  }
  return `b${max + 1}`;
}

export function spawnShell(
  shell: string,
  argsPrefix: string[],
  command: string,
  cwd: string,
): ReturnType<typeof spawn> {
  // cmd.exe /s strips the outermost quotes, so it needs a pair of its own or
  // `"C:\\Program Files\\x.exe" "arg"` breaks. PowerShell takes normal quoting.
  const isCmd = shell === 'cmd.exe';
  // a habit from cmd.exe; in bash it creates a file named nul that Windows can hardly delete
  if (process.platform === 'win32' && /bash\.exe$/i.test(shell)) command = command.replace(/(>\s*)nul(?=$|[\s;&|)])/gi, '$1/dev/null');
  return spawn(shell, [...argsPrefix, isCmd ? `"${command}"` : command], {
    cwd,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: isCmd,
    detached: process.platform !== 'win32', // own process group, so killTree reaches children
  });
}

export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F']);
    } catch {
      /* best-effort */
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL'); // the whole group
    } catch {
      try {
        process.kill(pid, 'SIGKILL'); // not a group leader
      } catch {
        /* already gone */
      }
    }
  }
}

function truncate(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  // errors and test results are at the end
  const head = text.slice(0, Math.floor(max * 0.3));
  const tail = text.slice(-Math.floor(max * 0.65));
  return `${head}\n...[output truncated, ${text.length - max} chars removed]...\n${tail}`;
}
export { truncate };

export interface ManagedSpawnOptions {
  shell: string;
  argsPrefix: string[];
  command: string;
  ctx: ToolContext;
  timeoutSec: number;
  /** Register immediately (run_in_background / Monitor); resolves the receipt at once. */
  registerNow?: boolean;
  /** Foreground: move to the background after this many seconds if still running. */
  migrateAfter?: number;
}

export interface ManagedTask {
  task: BgTask;
  /** Foreground callers await this; registered callers can ignore it. */
  wait: Promise<ToolOutcome>;
}

const BG_RECEIPT = (id: string, command: string): ToolOutcome => ({
  ok: true,
  output:
    `Command running in background with ID: ${id}\n` +
    `command: ${command}\n` +
    `Retrieve output with the TaskOutput tool (task_id: ${id}); kill it with TaskStop. ` +
    `It will also be reported to you when it finishes.`,
});

/**
 * Single engine for Bash / PowerShell / Monitor:
 * - registerNow: task registered immediately, receipt resolved at once,
 *   no timeout kill (own its cap externally).
 * - foreground with migrateAfter: registers and reports a background
 *   receipt if the command still runs after that many seconds.
 * - plain foreground: buffered output, timeout kill, abort kill.
 */
export function spawnManagedTask(opts: ManagedSpawnOptions): ManagedTask {
  const { shell, argsPrefix, command, ctx, timeoutSec } = opts;
  const tasks = bgRegistry(ctx);
  const child = spawnShell(shell, argsPrefix, command, ctx.workdir);
  const id = nextBgId(tasks);
  const task: BgTask = {
    id,
    command,
    child,
    stdout: '',
    stderr: '',
    done: false,
    code: null,
    started: Date.now(),
  };
  if (opts.registerNow) tasks.set(id, task);

  let settled = false;
  let resolveWait!: (outcome: ToolOutcome) => void;
  const wait = new Promise<ToolOutcome>((resolve) => {
    resolveWait = resolve;
  });
  const settle = (outcome: ToolOutcome) => {
    if (settled) return;
    settled = true;
    resolveWait(outcome);
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    task.stdout = (task.stdout + chunk.toString()).slice(-MAX_OUTPUT * 2);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    task.stderr = (task.stderr + chunk.toString()).slice(-MAX_OUTPUT * 2);
  });

  const abortHandler = () => {
    killTree(child.pid as number);
  };
  if (!opts.registerNow) {
    ctx.signal.addEventListener('abort', abortHandler, { once: true });
  }

  // Hard timeout applies only while the originating call is still waiting.
  const killTimer = opts.registerNow
    ? null
    : setTimeout(() => {
        if (!settled) killTree(child.pid as number);
      }, timeoutSec * 1000);

  const migrateTimer =
    opts.migrateAfter && !opts.registerNow
      ? setTimeout(() => {
          if (settled || ctx.signal.aborted) return;
          tasks.set(id, task);
          task.migrated = true;
          ctx.signal.removeEventListener('abort', abortHandler);
          if (killTimer) clearTimeout(killTimer);
          settle({
            ok: true,
            output:
              `Command still running after ${opts.migrateAfter}s — moved to background with ID ${id}.\n` +
              `Retrieve output with TaskOutput (task_id: ${id}); kill it with TaskStop. ` +
              `You will be notified when it finishes.`,
          });
        }, opts.migrateAfter * 1000)
      : null;

  child.on('error', (error) => {
    if (killTimer) clearTimeout(killTimer);
    if (migrateTimer) clearTimeout(migrateTimer);
    ctx.signal.removeEventListener('abort', abortHandler);
    task.done = true;
    task.code = -1;
    if (opts.registerNow || task.migrated) return;
    settle({ ok: false, output: `${error.message} (is the command on PATH?)` });
  });

  child.on('close', (code) => {
    if (killTimer) clearTimeout(killTimer);
    if (migrateTimer) clearTimeout(migrateTimer);
    ctx.signal.removeEventListener('abort', abortHandler);
    task.done = true;
    task.code = code;
    if (opts.registerNow || task.migrated) return; // TaskOutput/poller own it
    const combined = (task.stdout || '') + (task.stderr ? `\n[stderr] ${task.stderr}` : '');
    const killed = ctx.signal.aborted || code === null;
    settle({
      ok: code === 0 && !killed,
      output: killed
        ? truncate(combined) + '\n[command was interrupted/killed]'
        : !combined ? `(exited with code ${code})` : `${truncate(combined)}${code ? `\n[exit code ${code}]` : ''}`,
    });
  });

  if (opts.registerNow) settle(BG_RECEIPT(id, command));
  return { task, wait };
}

let gitBash: string | undefined;

/**
 * The shell for commands a model writes. Models write bash, so on Windows use
 * the one that comes with Git. Not any bash on PATH: that may be WSL, which
 * sees another file system. '' = there is none, use cmd.exe.
 */
function findGitBash(): string {
  if (gitBash !== undefined) return gitBash;
  const roots = [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')].flatMap((root) => (root ? [path.join(root, 'Git')] : []));
  try {
    // <Git>/mingw64/libexec/git-core
    roots.unshift(path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 }).trim(), '../../..'));
  } catch {
    /* no git on PATH */
  }
  return (gitBash = roots.map((root) => path.join(root, 'bin', 'bash.exe')).find((file) => fs.existsSync(file)) || '');
}

export function modelShell(): { shell: string; argsPrefix: string[] } {
  const bash = process.platform === 'win32' && findGitBash();
  return bash ? { shell: bash, argsPrefix: ['-c'] } : defaultShell();
}

/** The system's own shell, for commands the user writes. */
export function defaultShell(): { shell: string; argsPrefix: string[] } {
  return process.platform === 'win32'
    ? { shell: 'cmd.exe', argsPrefix: ['/d', '/s', '/c'] }
    : { shell: 'bash', argsPrefix: ['-c'] };
}

/** Below the usual patience a timeout means "stop it then"; above it, "wait that long". */
function patience(args: Record<string, unknown>): { timeoutSec: number; migrateAfter: number } {
  const seconds = Math.min(Number(args.timeout) || AUTO_BG_SECONDS, 600);
  return { timeoutSec: seconds < AUTO_BG_SECONDS ? seconds : 660, migrateAfter: Math.max(AUTO_BG_SECONDS, seconds) };
}

export function bashTool(): ToolDef {
  const tool: ToolDef = {
    name: 'Bash',
    description:
      'Run a shell command in the project folder: git, builds, tests, package managers, scripts. ' +
      'To read, search or change files use Read, Grep, Glob and Edit instead. ' +
      'Every call starts in the project folder, and nothing can be typed into it, so pass flags like --yes. ' +
      `A command still running after ${AUTO_BG_SECONDS} seconds moves to the background; give builds and test runs a timeout to wait longer. ` +
      'For servers and watchers set run_in_background.',
    permission: 'bash',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to run.' },
        timeout: {
          type: 'number',
          description: `Seconds to wait before it moves to the background (default ${AUTO_BG_SECONDS}, at most 600).`,
        },
        run_in_background: {
          type: 'boolean',
          description: 'Run without waiting; returns a task id for TaskOutput/TaskStop.',
        },
      },
      required: ['command'],
    },
    async run(args, ctx) {
      const command = String(args.command || '').trim();
      if (!command) return { ok: false, output: 'command is required' };
      const { shell, argsPrefix } = modelShell();
      const { wait } = spawnManagedTask({
        shell,
        argsPrefix,
        command,
        ctx,
        ...patience(args),
        registerNow: Boolean(args.run_in_background),
      });
      return await wait;
    },
    renderCall(args) {
      const bg = args.run_in_background ? ' [bg]' : '';
      return `Bash(${String(args.command || '').slice(0, 90)})${bg}`;
    },
    renderResult(outcome) {
      // the start says what ran, the end how it went
      const lines = outcome.output.split('\n').filter((line) => line.trim());
      const shown = lines.length > 6 ? [...lines.slice(0, 2), `… ${lines.length - 5} more lines`, ...lines.slice(-3)] : lines;
      return { ok: outcome.ok, text: shown.map((line) => line.slice(0, 300)).join('\n') };
    },
  };
  return tool;
}

/* ------------------------------------------------------- PowerShell tool */

export function powershellTool(): ToolDef {
  return {
    name: 'PowerShell',
    description:
      'Run a Windows PowerShell 5.1 command. Only for things Bash cannot do: the registry, Windows services, .NET objects. ' +
      'Works like Bash otherwise (timeout, run_in_background).',
    permission: 'bash',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'PowerShell script to execute.' },
        timeout: { type: 'number', description: 'Seconds to wait before it moves to the background.' },
        run_in_background: { type: 'boolean', description: 'Run without waiting; returns a task id.' },
      },
      required: ['command'],
    },
    async run(args, ctx) {
      const command = String(args.command || '').trim();
      if (!command) return { ok: false, output: 'command is required' };
      const { wait } = spawnManagedTask({
        shell: 'powershell.exe',
        argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
        command,
        ctx,
        ...patience(args),
        registerNow: Boolean(args.run_in_background),
      });
      return await wait;
    },
    renderCall(args) {
      return `PowerShell(${String(args.command || '').slice(0, 90)})`;
    },
    renderResult(outcome) {
      return { ok: outcome.ok, text: outcome.output.split('\n')[0].slice(0, 180) };
    },
  };
}
