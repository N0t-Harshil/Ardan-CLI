// Anthropic Messages streaming adapter (native SSE wire format).
import { loadImages } from '../images.ts';
import { ProviderError } from '../types.ts';
import type {
  ChatMessage,
  Provider,
  StreamEvent,
  ToolCall,
  ToolDef,
} from '../types.ts';
import type { ProviderMeta } from './base.ts';
import { readErrorBody, streamSse } from './sse.ts';

const API_VERSION = '2023-06-01';

interface ContentBlock {
  type: string;
  [key: string]: unknown;
}

function buildContentBlocks(
  messages: ChatMessage[],
): { system: string; messages: Array<{ role: string; content: ContentBlock[] }> } {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');

  const wire: Array<{ role: string; content: ContentBlock[] }> = [];
  // Thinking blocks must be replayed while a tool loop is running and may be
  // left out afterwards, so send only those newer than the last user prompt.
  const lastPrompt = messages.findLastIndex((m) => m.role === 'user');
  for (const [index, msg] of messages.entries()) {
    if (msg.role === 'system') continue;
    if (msg.role === 'assistant') {
      const blocks: ContentBlock[] = index > lastPrompt ? ((msg.thinking || []) as ContentBlock[]).filter((block) => /thinking$/.test(block.type)) : [];
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      for (const call of msg.toolCalls || []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
      }
      wire.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: ' ' }] });
      continue;
    }
    if (msg.role === 'tool') {
      // tool results ride inside the next user message (merge consecutive)
      const block: ContentBlock = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId || '',
        content: msg.content || '',
      };
      const last = wire[wire.length - 1];
      if (last && last.role === 'user' && last.content.some((b: any) => b.type === 'tool_result')) {
        last.content.push(block);
      } else {
        wire.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const images = loadImages(msg.images).map((image) => ({
      type: 'image',
      source: { type: 'base64', media_type: image.type, data: image.data },
    }));
    wire.push({ role: 'user', content: [...images, { type: 'text', text: msg.content }] });
  }
  return { system, messages: wire };
}

/** Claude 4.5 and older take a token budget; newer models only accept adaptive thinking. */
function usesThinkingBudget(model: string): boolean {
  return /claude-3|-4-[0-5](?!\d)|-4-20\d{6}/.test(model);
}

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';
  readonly model: string;
  readonly label = 'anthropic';
  private readonly apiKey: string;
  private readonly baseUrlOverride?: string;
  private readonly maxTokens: number;
  private readonly alwaysThinking: boolean;
  private readonly maxThinkingTokens: number;
  private readonly reasoningEffort?: string;

  constructor(
    meta: ProviderMeta,
    apiKey: string,
    baseUrlOverride?: string,
    options?: { maxTokens?: number; alwaysThinking?: boolean; maxThinkingTokens?: number; reasoningEffort?: string },
  ) {
    this.apiKey = apiKey;
    this.baseUrlOverride = baseUrlOverride;
    this.model = meta.model;
    this.maxTokens = options?.maxTokens || 8192;
    this.reasoningEffort = options?.reasoningEffort;
    this.alwaysThinking = Boolean(options?.alwaysThinking);
    this.maxThinkingTokens = Math.max(1024, Math.min(options?.maxThinkingTokens || 4096, this.maxTokens - 1024));
  }

  private get url(): string {
    const base = (this.baseUrlOverride || 'https://api.anthropic.com').replace(/\/$/, '');
    return `${base}/v1/messages`;
  }

  private headers(): Record<string, string> {
    return {
      'x-api-key': this.apiKey,
      'anthropic-version': API_VERSION,
      'Content-Type': 'application/json',
    };
  }

  async *stream(
    messages: ChatMessage[],
    tools: ToolDef[],
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const { system, messages: wire } = buildContentBlocks(messages);
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.maxTokens,
      messages: wire,
      stream: true,
    };
    if (this.alwaysThinking) {
      body.thinking = usesThinkingBudget(this.model)
        ? { type: 'enabled', budget_tokens: this.maxThinkingTokens }
        : { type: 'adaptive', display: 'summarized' };
    }
    if (this.reasoningEffort && !usesThinkingBudget(this.model)) body.output_config = { effort: this.reasoningEffort };
    // a tool loop sends the whole conversation every step; cached input costs a tenth.
    // Other servers that speak this protocol may not know the field.
    if (!this.baseUrlOverride || /\banthropic\.com$/.test(new URL(this.baseUrlOverride).hostname)) {
      body.cache_control = { type: 'ephemeral' };
    }
    if (system) body.system = system;
    if (tools.length) {
      body.tools = tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    const response = await fetch(this.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok || !response.body) {
      const detail = response.body ? await readErrorBody(response) : '';
      throw new ProviderError(`HTTP ${response.status}: ${detail}`, this.name, response.status);
    }

    // wire blocks as sent; tool input arrives as JSON fragments
    const blocks = new Map<number, { block: any; json: string }>();
    let stopReason = '';
    const usage = { input: 0, output: 0 };

    for await (const payload of streamSse(response.body)) {
      let event: any;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }
      switch (event?.type) {
        case 'message_start': {
          const counts = event.message?.usage || {};
          usage.input = (counts.input_tokens || 0) + (counts.cache_creation_input_tokens || 0) + (counts.cache_read_input_tokens || 0);
          break;
        }
        case 'content_block_start': {
          blocks.set(event.index, { block: { ...event.content_block }, json: '' });
          break;
        }
        case 'content_block_delta': {
          const slot = blocks.get(event.index);
          if (!slot) break;
          const delta = event.delta || {};
          if (delta.type === 'text_delta') yield { type: 'text', text: delta.text };
          if (delta.type === 'thinking_delta' && delta.thinking) {
            slot.block.thinking = (slot.block.thinking || '') + delta.thinking;
            yield { type: 'thinking', text: delta.thinking };
          }
          if (delta.type === 'signature_delta') slot.block.signature = delta.signature;
          if (delta.type === 'input_json_delta') slot.json += delta.partial_json;
          break;
        }
        case 'content_block_stop': {
          const slot = blocks.get(event.index);
          if (!slot) break;
          const { block, json } = slot;
          if (block.type === 'thinking' || block.type === 'redacted_thinking') {
            yield { type: 'thinking_block', block };
          }
          if (block.type === 'tool_use') {
            let args: Record<string, unknown> = {};
            try {
              args = json ? JSON.parse(json) : {};
            } catch {
              args = { _raw: json };
            }
            yield { type: 'tool_call', call: { id: block.id, name: block.name, args } };
          }
          break;
        }
        case 'error':
          throw new ProviderError(event.error?.message || 'stream error', this.name);
        case 'message_delta': {
          stopReason = event.delta?.stop_reason || stopReason;
          usage.output = event.usage?.output_tokens || usage.output; // cumulative
          break;
        }
        default:
          break;
      }
    }

    if (stopReason === 'max_tokens') {
      // Anthropic caps low; surface instead of silently truncating.
      yield { type: 'text', text: '\n[truncated: response hit max_tokens]' };
    }
    if (stopReason === 'refusal') yield { type: 'text', text: '\n[the model declined to answer]' };
    yield { type: 'end', usage };
  }

  private modelList(): Promise<Response> {
    return fetch(`${this.url.replace(/messages$/, 'models')}?limit=100`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(8_000),
    });
  }

  async listModels(): Promise<string[]> {
    try {
      const response = await this.modelList();
      if (!response.ok) return [];
      const parsed = await response.json();
      return (parsed?.data || []).map((m: any) => String(m.id || '')).filter(Boolean);
    } catch {
      return [];
    }
  }

  async health(): Promise<string> {
    if (!this.apiKey) return 'no API key';
    try {
      const response = await this.modelList();
      return response.ok ? 'anthropic reachable, key accepted' : `HTTP ${response.status}: key rejected or API error`;
    } catch (error) {
      return `unreachable: ${(error as Error).message}`;
    }
  }
}
