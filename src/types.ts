// Shared types for the Ardan agent loop (openclaude/Claude-Code-style).

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  /** Gemini's proof of the reasoning behind the call; sent back unchanged. */
  readonly signature?: string;
}

/** Provider-neutral message. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Image files attached to a user message. */
  images?: string[];
  /** For assistant messages with tool calls. */
  toolCalls?: ToolCall[];
  /** For tool results. */
  toolCallId?: string;
  /** Signed provider thinking blocks; must be sent back while a tool loop is running. */
  thinking?: Array<Record<string, unknown>>;
}

export type ToolOutcome = {
  ok: boolean;
  output: string;
};

export interface ToolContext {
  workdir: string;
  sessionId: string;
  signal: AbortSignal;
  /** Extra state bag (todo list, mcp servers, ...). */
  state: Map<string, unknown>;
}

export interface ToolDef {
  readonly name: string;
  readonly description: string;
  readonly parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  /**
   * How the permission gate treats this tool when mode is "ask".
   * read-only tools run silently.
   */
  readonly permission: 'auto' | 'write' | 'bash' | 'mcp' | 'web';
  /** Calls next to each other in one reply run at the same time. */
  readonly parallel?: boolean;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
  /** One-line summary shown before execution. */
  renderCall(args: Record<string, unknown>): string;
  renderResult(outcome: ToolOutcome): { ok: boolean; text: string };
}

export type StreamEvent =
  | { type: 'text'; text: string }
  /** Live reasoning text, shown but never part of the answer. */
  | { type: 'thinking'; text: string }
  /** A complete provider-native thinking block to replay (Anthropic). */
  | { type: 'thinking_block'; block: Record<string, unknown> }
  | { type: 'notice'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  /** `model` is set when another provider than the requested one answered. */
  | { type: 'end'; tokensPerSecond?: number; usage?: Usage; model?: string };

/** Token counts as billed by the provider, cached input included. */
export interface Usage {
  input: number;
  output: number;
}

export interface Provider {
  readonly name: string;
  readonly model: string;
  /** marks the *kind* shown in the badge (openai-compat / native / local) */
  readonly label: string;
  stream(
    messages: ChatMessage[],
    tools: ToolDef[],
    signal: AbortSignal,
  ): AsyncIterable<StreamEvent>;
  listModels?(): Promise<string[]>;
  health?(): Promise<string>;
}

export class ProviderError extends Error {
  readonly provider: string;
  readonly status?: number;

  constructor(message: string, provider: string, status?: number) {
    super(`[${provider}] ${message}`);
    this.provider = provider;
    this.status = status;
  }
}
/** Permission answers. */
/** 'rule': allow and remember this exact call. 'tell': deny, and the user explains. */
export type PermissionAnswer = 'allow' | 'always' | 'rule' | 'deny' | 'tell';

/** A program Ardan starts, or the address of a server on the web. */
export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  /** Sent with every request; ${NAME} is replaced from the environment. */
  headers?: Record<string, string>;
  /** For servers whose browser login needs an app you registered yourself. */
  oauth?: { clientId: string; clientSecret?: string; callbackPort?: number };
}

export interface Settings {
  defaultProvider: string;
  model?: string;
  /** ask | acceptEdits | bypass */
  permissions: 'ask' | 'acceptEdits' | 'bypass';
  maxTurns: number;
  /** Longest answer; unset = 16000 for models that reason, 8192 otherwise. */
  maxTokens?: number;
  providers?: Record<
    string,
    { type: 'openai' | 'local'; apiBase?: string; apiKey?: string; model?: string }
  >;
  mcpServers?: Record<
    string,
    McpServerConfig
  >;
  hooks?: Record<string, Array<{ matcher?: string; command: string; timeout?: number }>>;
  /** OpenAI-compatible reasoning_effort passthrough (e.g. "low"/"medium"/"high"). */
  reasoningEffort?: string;
  /** Extended thinking (Anthropic thinking blocks, Gemini thinkingBudget). */
  alwaysThinking?: boolean;
  maxThinkingTokens?: number;
  /** "Tool" or "Tool(pattern)", * matches anything. Deny wins, even over --yes. */
  permissionRules?: { allow?: string[]; deny?: string[] };
  /** Command whose first output line is shown at the right of the status line; gets the session as JSON on stdin. */
  statusLine?: string;
  /** Colours for a dark (default) or light terminal. */
  theme?: 'dark' | 'light';
  /** Ring the terminal bell when a long task is done or a question waits (default true). */
  bell?: boolean;
  /** Context size in tokens; older messages are summarized at 80% of it. */
  contextTokens?: number;
  /** Sub-agent name (or "default") -> "provider" or "provider/model". */
  agentRouting?: Record<string, string>;
  /** LSP servers (stdio) for the Diagnostics tool: name -> {command, extensions?}. */
  lspServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string>; extensions?: string[] }>;
}

export interface SessionEvent {
  type: 'user' | 'assistant' | 'tool_result' | 'summary';
  text?: string;
  /** Context sent ahead of a user prompt (attached files, active goal). */
  prefix?: string;
  /** Image files attached to a user prompt. */
  images?: string[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  ok?: boolean;
  output?: string;
}

export const WORKDIR_IGNORES = new Set([
  '.git', '.hg', 'node_modules', '__pycache__', '.venv', 'venv', 'dist',
  'build', 'target', '.next', '.pytest_cache', '.ardan-output', 'coverage',
  '.mypy_cache', '.DS_Store', '.idea', '.vs', 'site-packages',
]);
