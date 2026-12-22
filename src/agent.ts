// The Ardan agent loop: stream -> tool calls -> results -> repeat.
// openclaude/Claude-Code style single loop with permission gates and
// context trimming.
import type {
  ChatMessage,
  Provider,
  StreamEvent,
  ToolCall,
  ToolContext,
  ToolDef,
  ToolOutcome,
  Usage,
} from './types.ts';
import { scanToolJson } from './utils/tooljson.ts';

export interface PermissionGate {
  (tool: ToolDef, args: Record<string, unknown>): Promise<boolean>;
}

export interface RenderEvent {
  type: 'text' | 'thinking' | 'notice' | 'tool_call' | 'tool_result' | 'turn_start' | 'turn_end' | 'status' | 'error';
  text?: string;
  tool?: string;
  call?: string;
  ok?: boolean;
  result?: string;
  /** What a file edit changed, for display. */
  diff?: string[];
  turn?: number;
  tokensPerSecond?: number;
}

export interface LoopOptions {
  provider: Provider;
  tools: ToolDef[];
  /** Running conversation (neutral), mutated in place. */
  history: ChatMessage[];
  input: string;
  workdir: string;
  maxTurns?: number;
  permissionGate: PermissionGate;
  onEvent: (event: RenderEvent) => void;
  onAssistantTurn?: (turn: { text: string; toolCalls: ToolCall[] }) => void;
  onToolResult?: (result: { call: ToolCall; outcome: ToolOutcome }) => void;
  /** Called once per model request that reported token counts. */
  onUsage?: (model: string, usage: Usage) => void;
  signal?: AbortSignal;
  state?: Map<string, unknown>;
  /** entities appended per-loop (e.g. @file contents) */
  extraContextPrefix?: string;
  /** Image files sent with the prompt. */
  images?: string[];
}

const MAX_TOOL_OUTPUT = 30_000;
const COMPACT_BELOW = 140; // message count that triggers trims

export interface LoopResult {
  text: string;
  toolCallsUsed: number;
  aborted: boolean;
  /** The provider errored or the step limit was hit before a final answer. */
  failed?: boolean;
}

export async function runAgentLoop(options: LoopOptions): Promise<LoopResult> {
  const {
    provider,
    tools,
    history,
    input,
    workdir,
    maxTurns = Number(process.env.ARDAN_MAX_TURNS || 30),
    permissionGate,
    onEvent,
    signal = new AbortController().signal,
  } = options;

  if (input) {
    history.push({
      role: 'user',
      content: options.extraContextPrefix ? `${options.extraContextPrefix}\n\n${input}` : input,
      ...(options.images?.length ? { images: options.images } : {}),
    });
  }

  const state: Map<string, unknown> = options.state || new Map();
  const ctx: ToolContext = { workdir, sessionId: 'inline', signal, state };

  let toolCallsUsed = 0;
  let aborted = false;
  let lastText = '';
  const usedIds = new Set(history.flatMap((m) => (m.toolCalls || []).map((call) => call.id)));
  const timing = {
    started: 0,
    streamedChars: 0,
    lastTokensPerSecond: 0,
  };

  for (let turn = 1; turn <= Math.max(1, maxTurns); turn++) {
    if (signal.aborted) {
      aborted = true;
      break;
    }

    maybeCompact(history);
    onEvent({ type: 'turn_start', turn });

    let assistantText = '';
    let calls: ToolCall[] = [];
    const thinking: Array<Record<string, unknown>> = [];

    timing.started = performance.now();
    timing.streamedChars = 0;

    try {
      for await (const event of provider.stream(
        history,
        tools,
        signal,
      )) {
        const typed = event as StreamEvent;
        if (typed.type === 'text') {
          assistantText += typed.text;
          timing.streamedChars += typed.text.length;
          onEvent({ type: 'text', text: typed.text });
        } else if (typed.type === 'thinking' || typed.type === 'notice') {
          onEvent({ type: typed.type, text: typed.text });
        } else if (typed.type === 'thinking_block') {
          thinking.push(typed.block);
        } else if (typed.type === 'tool_call') {
          calls.push(typed.call);
        } else if (typed.type === 'end') {
          if (typed.usage) options.onUsage?.(typed.model || `${provider.name}/${provider.model}`, typed.usage);
          const duration = Math.max(0.25, (performance.now() - timing.started) / 1000);
          timing.lastTokensPerSecond = typed.tokensPerSecond || Math.round((timing.streamedChars / 4) / duration);
          onEvent({ type: 'status', tokensPerSecond: timing.lastTokensPerSecond });
        }
      }
    } catch (error) {
      if (signal.aborted) {
        aborted = true;
        break;
      }
      onEvent({
        type: 'error',
        text: `${provider.name}: ${(error as Error).message}`,
      });
      return {
        text: assistantText || '',
        toolCallsUsed,
        aborted,
        failed: true,
      };
    }

    let finalText = assistantText;
    if (!calls.length) {
      // Fallback: models without native tool-calling emit tool JSON as text.
      const scan = scanToolJson(
        finalText,
        options.tools.map((tool) => tool.name),
      );
      if (scan.calls.length) {
        calls.push(...scan.calls);
        finalText = scan.cleanedText;
        onEvent({ type: 'text', text: '\n' });
      }
    }

    // Text-JSON calls and some providers derive ids from the tool name; APIs
    // reject a conversation in which two calls share an id.
    calls = calls.map((call) => {
      let id = call.id;
      for (let n = 2; usedIds.has(id); n++) id = `${call.id}_${n}`;
      usedIds.add(id);
      return { ...call, id, args: coerceBooleans(call.args, tools.find((t) => t.name === call.name)) };
    });
    if (finalText.trim()) lastText = finalText;

    history.push({
      role: 'assistant',
      content: finalText,
      toolCalls: calls.length ? calls : undefined,
      thinking: thinking.length ? thinking : undefined,
    });
    options.onAssistantTurn?.({ text: finalText, toolCalls: calls });
    onEvent({ type: 'turn_end', turn });

    if (!calls.length) {
      return { text: finalText, toolCallsUsed, aborted };
    }

    for (const call of calls) {
      if (signal.aborted) {
        // every tool call needs a result, or the next API request is rejected
        aborted = true;
        const outcome: ToolOutcome = { ok: false, output: INTERRUPTED };
        history.push({ role: 'tool', toolCallId: call.id, content: `(ERROR) ${INTERRUPTED}` });
        options.onToolResult?.({ call, outcome });
        continue;
      }
      const tool = options.tools.find((t) => t.name === call.name);
      toolCallsUsed++;
      onEvent({ type: 'tool_call', tool: call.name, call: tool ? tool.renderCall(call.args) : JSON.stringify(call.args).slice(0, 90) });

      let outcome: ToolOutcome;
      if (!tool) {
        outcome = {
          ok: false,
          output: `Unknown tool "${call.name}". Available: ${options.tools.map((t) => t.name).join(', ')}`,
        };
      } else {
        const allowed = await permissionGate(tool, call.args);
        if (signal.aborted) {
          outcome = { ok: false, output: INTERRUPTED };
        } else if (!allowed) {
          outcome = { ok: false, output: 'The user denied permission for this tool call. Stop asking for it; proceed differently or finish with what you have.' };
        } else {
          try {
            outcome = await untilAborted(tool.run(call.args, ctx), signal);
          } catch (error) {
            outcome = { ok: false, output: `tool error: ${(error as Error).message}` };
          }
        }
      }

      const rendered = tool ? tool.renderResult(outcome) : { ok: false, text: outcome.output.slice(0, 150) };
      onEvent({
        type: 'tool_result',
        ok: rendered.ok,
        result: rendered.text,
        tool: call.name,
      });

      const clipped =
        outcome.output.length > MAX_TOOL_OUTPUT
          ? `${outcome.output.slice(0, MAX_TOOL_OUTPUT)}\n...[clipped]`
          : outcome.output;
      history.push({
        role: 'tool',
        toolCallId: call.id,
        content: `(${outcome.ok ? 'OK' : 'ERROR'}) ${clipped}`,
      });
      options.onToolResult?.({ call, outcome });
    }

    if (aborted || signal.aborted) {
      aborted = true;
      break;
    }
  }

  if (!aborted) {
    onEvent({
      type: 'error',
      text: `stopped after ${maxTurns} steps without finishing (raise "maxTurns" in settings or ARDAN_MAX_TURNS); say "continue" to go on`,
    });
  }
  return { text: lastText, toolCallsUsed, aborted, failed: !aborted };
}

/* ------------------------------------------------------------ helpers */

/** Small models send booleans as strings, and "false" is truthy. */
function coerceBooleans(args: Record<string, unknown>, tool?: ToolDef): Record<string, unknown> {
  const out = { ...args };
  for (const [key, schema] of Object.entries(tool?.parameters.properties || {})) {
    if ((schema as { type?: string })?.type !== 'boolean' || typeof out[key] !== 'string') continue;
    const text = (out[key] as string).trim().toLowerCase();
    if (text === 'true' || text === 'false') out[key] = text === 'true';
  }
  return out;
}

const INTERRUPTED = 'Interrupted by the user before this tool finished.';

/** Let Ctrl+C win over tools that ignore the signal, after a grace period for those that report partial output. */
async function untilAborted(run: Promise<ToolOutcome>, signal: AbortSignal): Promise<ToolOutcome> {
  let onAbort = (): void => {};
  let timer: NodeJS.Timeout | undefined;
  const interrupted = new Promise<ToolOutcome>((resolve) => {
    onAbort = () => {
      timer = setTimeout(() => resolve({ ok: false, output: INTERRUPTED }), 700);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([run, interrupted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Crude context guard: when neutral history gets very long, drop the
 * oldest non-system, non-recent messages and note the trim.
 */
function maybeCompact(history: ChatMessage[]): void {
  if (history.length < COMPACT_BELOW) return;
  const system = history.filter((m) => m.role === 'system');
  const recent = history.slice(-39);
  // a tool result whose call was trimmed away is rejected by the APIs
  while (recent[0]?.role === 'tool') recent.shift();
  history.length = 0;
  history.push(
    ...system,
    {
      role: 'user',
      content: '[older conversation trimmed to fit the context window; continue with the latest task]',
    },
    // signed thinking is only valid with the exact messages that preceded it
    ...recent.filter((m) => m.role !== 'system').map((m) => ({ ...m, thinking: undefined })),
  );
}

export function systemPrompt(options: {
  workdir: string;
  providerLabel: string;
  tools: ToolDef[];
  planMode: boolean;
  memory?: string;
  agentsSummary?: string;
  skillsSummary?: string;
  outputStyle?: string;
}): string {
  const platformNote =
    process.platform === 'win32'
      ? 'The OS is Windows. Shell commands run through cmd.exe. Use dir, never ls, in Bash. Prefer node -e for scripting.'
      : 'The OS is POSIX. Bash runs commands with bash -c.';
  const toolLines = options.tools.map((tool) => `  - ${tool.name}: ${tool.description}`).join('\n');
  const memoryBlock = options.memory
    ? `\n\nPROJECT MEMORY:\n${options.memory.slice(0, 6000)}`
    : '';
  const planBlock = options.planMode
    ? '\n\nYou are in PLAN MODE. Research with the read-only tools, ask the user questions when requirements are ambiguous (AskUserQuestion), then present a numbered implementation plan as your final response and call ExitPlanMode. Write tools are hidden while planning.'
    : '\n\nFor larger or ambiguous tasks, consider EnterPlanMode first; present a plan, get approval, then implement.';
  const agentsBlock = options.agentsSummary
    ? `\n\nCUSTOM SUBAGENTS - delegate with the Task tool's "subagent" argument:\n${options.agentsSummary}`
    : '';
  const skillsBlock = options.skillsSummary
    ? `\n\nSKILLS - load playbook instructions with the Skill tool when a listed domain matches the task:\n${options.skillsSummary}`
    : '';
  const styleBlock = options.outputStyle ? `\n\n${options.outputStyle}` : '';
  return `You are Ardan, an expert coding agent inside the terminal at: ${options.workdir}

Today: ${new Date().toDateString()}. Provider: ${options.providerLabel}.
${platformNote}

RESPONSIBILITIES
- Work step by step. Use the tools to read, inspect, write, edit, run and verify.
- Prefer Grep/Glob/RepoMap/Read over Bash for exploration.
- Edit files with exact-match Edit; Write only for new files or full rewrites.
- Track multi-step work with TaskCreate/TaskUpdate instead of guessing.
- Never invent tool results. If something fails, observe the error and adapt.
- Final responses: concise, no tool chatter, code fences for code.

AVAILABLE TOOLS
${toolLines}${planBlock}${agentsBlock}${skillsBlock}${styleBlock}${memoryBlock}`;
}
