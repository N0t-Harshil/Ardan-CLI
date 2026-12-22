// Hooks: settings-configured shell commands run at lifecycle events,
// openclaude-style. Supported events:
//   SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop,
//   SubagentStop, PreCompact, Notification, SessionEnd
//
// settings.json shape:
//   "hooks": {
//     "PreToolUse": [
//       { "matcher": "Bash|Write", "command": "guard.cmd", "timeout": 10 }
//     ]
//   }
// The hook receives a JSON payload on stdin: { event, tool, args, session,
// cwd }. Non-zero exit from PreToolUse BLOCKS the action (stdout becomes the
// denial reason); JSON stdout { "decision": "approve"|"block", "systemMessage":
// "..." } is honored when present.
import { spawn } from 'node:child_process';
import { withoutSecrets } from '../project.ts';
import { defaultShell, modelShell } from '../tools/bash.ts';
import type { Settings } from '../types.ts';

export type HookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'SubagentStop'
  | 'PreCompact'
  | 'Notification'
  | 'SessionEnd';

export const HOOK_EVENTS: HookEvent[] = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'SessionStart', 'Stop', 'SubagentStop', 'PreCompact', 'Notification', 'SessionEnd'];

export interface HookEntry {
  matcher?: string;
  command: string;
  timeout?: number;
  /** Folder of the plugin it came with. Those follow the published plugin rules: only exit code 2 blocks. */
  plugin?: string;
  /** Folder of the project or plugin that brought it; unset for the user's own. */
  from?: string;
}

export interface HookPayload {
  event: HookEvent | 'StatusLine';
  tool?: string;
  args?: unknown;
  session?: string;
  cwd?: string;
  prompt?: string;
  message?: string;
  /** For the status line command. */
  status?: Record<string, unknown>;
  /** Stop: this turn was itself caused by a Stop hook. */
  stopHookActive?: boolean;
}

export interface HookResult {
  blocked: boolean;
  decision?: 'approve' | 'block';
  systemMessage?: string;
  /** Text the hook adds for the model. */
  context?: string;
  output: string;
}

export function hooksFor(
  settings: Pick<Settings, 'hooks'>,
  event: HookEvent,
): HookEntry[] {
  const dict = settings.hooks || {};
  return dict[event] || [];
}

/** matcher is a regex-ish pipe list of tool names ("Bash|Write"); empty = all. */
export function hookMatches(entry: HookEntry, toolName?: string): boolean {
  if (!entry.matcher || entry.matcher === '*') return true;
  if (!toolName) return false;
  try {
    return new RegExp(`^(?:${entry.matcher})(?:$|__)`).test(toolName);
  } catch {
    return entry.matcher.split('|').includes(toolName);
  }
}

export async function runHook(
  entry: HookEntry,
  payload: HookPayload,
  workdir: string,
): Promise<HookResult> {
  return await new Promise<HookResult>((resolve) => {
    let child;
    try {
      // published plugins are written for bash
      const root = entry.plugin?.replace(/\\/g, '/');
      const { shell, argsPrefix } = entry.plugin ? modelShell() : defaultShell();
      const command = root ? entry.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', root) : entry.command;
      const isCmd = shell === 'cmd.exe';
      const args = [...argsPrefix, isCmd ? `"${command}"` : command];
      child = spawn(shell, args, {
        cwd: workdir,
        env: {
          ...(entry.from ? withoutSecrets(process.env) : process.env),
          ARDAN_HOOK_EVENT: payload.event,
          ARDAN_HOOK_TOOL: payload.tool || '',
          ...(root ? { CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: workdir } : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: isCmd,
      });
    } catch (error) {
      resolve({ blocked: false, output: `hook spawn failed: ${(error as Error).message}` });
      return;
    }

    const timer = setTimeout(() => child.kill(), (entry.timeout || 20) * 1000);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ blocked: false, output: `hook error: ${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const output = stdout.trim();
      let decision: 'approve' | 'block' | undefined;
      let systemMessage: string | undefined;
      let context: string | undefined;
      let reason: string | undefined;
      if (output.startsWith('{')) {
        try {
          const parsed = JSON.parse(output);
          const specific = parsed.hookSpecificOutput || {};
          decision = specific.permissionDecision === 'deny' ? 'block' : parsed.decision;
          reason = specific.permissionDecisionReason || parsed.reason;
          context = specific.additionalContext;
          systemMessage = parsed.systemMessage;
        } catch {
          /* plain text output */
        }
      }
      // what a plugin's hook prints at these moments is meant for the model
      if (entry.plugin && code === 0 && !output.startsWith('{') && ['SessionStart', 'UserPromptSubmit'].includes(payload.event)) context = output;
      resolve({
        blocked: (entry.plugin ? code === 2 : code !== 0) || decision === 'block',
        decision,
        systemMessage,
        context: context?.slice(0, 10_000) || undefined,
        output: reason || output || (code ? stderr.trim() : ''),
      });
    });

    // A hook may exit without reading stdin (e.g. `exit 1`); the resulting
    // EPIPE arrives as an 'error' event and would otherwise crash Ardan.
    child.stdin.on('error', () => undefined);
    child.stderr?.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-4000)));
    try {
      child.stdin.end(JSON.stringify({
        ...payload,
        // the names published hooks look for
        hook_event_name: payload.event, tool_name: payload.tool, tool_input: payload.args, session_id: payload.session, stop_hook_active: payload.stopHookActive,
      }));
    } catch {
      /* stdin closed already */
    }
  });
}

export function describeHookBlock(result: HookResult): string {
  return result.systemMessage || result.output || 'Blocked by a PreToolUse hook.';
}
