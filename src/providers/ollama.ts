// Ollama native /api/chat streaming adapter (100% local, zero cost).
import { loadImages } from '../images.ts';
import http from 'node:http';
import https from 'node:https';
import { ProviderError } from '../types.ts';
import type {
  ChatMessage,
  Provider,
  StreamEvent,
  ToolCall,
  ToolDef,
  Usage,
} from '../types.ts';
import type { ProviderMeta } from './base.ts';

export const NUM_CTX = Number(process.env.ARDAN_OLLAMA_NUM_CTX || 32768);

/**
 * POST and stream the response body with node:http. Unlike global fetch
 * (undici, 300s headersTimeout) there is no cap on time-to-first-byte:
 * a CPU-only machine can need minutes to load a 14B model and prefill
 * the tool catalog before Ollama sends its first header.
 */
function postStream(
  url: string,
  payload: string,
  signal: AbortSignal,
): Promise<{ status: number; chunks: AsyncIterable<Buffer> }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const request = client.request(
      target,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        signal,
      },
      (response) => resolve({ status: response.statusCode || 0, chunks: response }),
    );
    request.on('error', reject);
    request.end(payload);
  });
}

interface OllamaToolCallWire {
  function: { name: string; arguments: Record<string, unknown> };
}

function toOllamaMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((msg) => {
    if (msg.role === 'assistant') {
      const wire: Record<string, unknown> = { role: 'assistant', content: msg.content || '' };
      if (msg.toolCalls?.length) {
        wire.tool_calls = msg.toolCalls.map((call) => ({
          function: { name: call.name, arguments: call.args },
        }));
      }
      return wire;
    }
    const images = loadImages(msg.images).map((image) => image.data);
    return { role: msg.role, content: msg.content || '', ...(images.length ? { images } : {}) };
  });
}

/** Tools as text, for models without tool support. The agent loop reads the calls from the answer. */
function describeTools(body: Record<string, unknown>, messages: ChatMessage[], tools: ToolDef[]): void {
  delete body.tools;
  const list = tools.map((tool) => {
    const fields = Object.entries(tool.parameters.properties).map(([name, schema]) => {
      const { type, description } = schema as { type?: string; description?: string };
      return `    ${name} (${type}${tool.parameters.required?.includes(name) ? ', required' : ''}): ${description || ''}`;
    });
    return [`- ${tool.name}: ${tool.description}`, ...fields].join('\n');
  }).join('\n');
  const [system, ...rest] = messages[0]?.role === 'system' ? messages : [{ role: 'system' as const, content: '' }, ...messages];
  body.messages = toOllamaMessages([
    { ...system, content: `${system.content}\n\nTOOLS\nTo use a tool, reply with only this JSON, one call at a time, and wait for the result:\n{"name": "Read", "arguments": {"file_path": "src/app.js"}}\nWhen you are done, answer in plain text.\n${list}` },
    // such models know neither tool calls nor tool results
    ...rest.map((message): ChatMessage => (message.role === 'tool' ? { role: 'user', content: `[tool result] ${message.content}` }
      : message.toolCalls ? { role: 'assistant', content: [message.content, ...message.toolCalls.map(({ name, args }) => JSON.stringify({ name, arguments: args }))].filter(Boolean).join('\n') }
        : message)),
  ]);
}

export class OllamaProvider implements Provider {
  readonly name = 'ollama';
  readonly model: string;
  readonly label = 'local';
  private readonly baseUrl: string;
  private readonly maxTokens: number;

  lastTokensPerSecond = 0;
  /** The model has no tool support of its own, so the prompt explains the tools. */
  private describesTools = false;

  constructor(
    meta: ProviderMeta,
    baseUrl: string,
    maxTokens = 8192,
  ) {
    this.baseUrl = baseUrl;
    this.model = meta.model;
    this.maxTokens = maxTokens;
  }

  async *stream(
    messages: ChatMessage[],
    tools: ToolDef[],
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: toOllamaMessages(messages),
      stream: true,
      // num_predict caps runaway generations (small models can loop forever)
      options: { temperature: 0.2, num_ctx: NUM_CTX, num_predict: this.maxTokens },
    };
    if (tools.length) {
      body.tools = tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    const post = () => postStream(`${this.baseUrl.replace(/\/$/, '')}/api/chat`, JSON.stringify(body), signal);
    if (tools.length && this.describesTools) describeTools(body, messages, tools);
    let response: { status: number; chunks: AsyncIterable<Buffer> };
    let detail = '';
    try {
      response = await post();
      if (response.status === 400) {
        for await (const part of response.chunks) detail += part.toString('utf8');
        if (tools.length && !this.describesTools && /does not support tools/.test(detail)) {
          this.describesTools = true;
          describeTools(body, messages, tools);
          detail = '';
          response = await post();
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      const refused = code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH';
      throw new ProviderError(
        refused
          ? `Ollama unreachable at ${this.baseUrl}. Start it with: ollama serve  (${code})`
          : `Ollama request failed at ${this.baseUrl}: ${(error as Error).message}`,
        'ollama',
      );
    }

    if (response.status < 200 || response.status >= 300) {
      if (!detail) for await (const part of response.chunks) detail += part.toString('utf8');
      if (response.status === 404) {
        throw new ProviderError(
          `model '${this.model}' not pulled. Run: ollama pull ${this.model}`,
          'ollama',
          404,
        );
      }
      throw new ProviderError(`HTTP ${response.status}: ${detail.slice(0, 300)}`, 'ollama', response.status);
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let callIndex = 0;
    let tokensPerSecond = 0;
    let usage: Usage | undefined;

    const handleLine = async (line: string): Promise<AsyncGenerator<StreamEvent>> => (async function* () {
      const chunk = JSON.parse(line);
      const message = chunk?.message || {};
      if (message.content) yield { type: 'text', text: message.content } as StreamEvent;
      if (Array.isArray(message.tool_calls)) {
        for (const wire of message.tool_calls as OllamaToolCallWire[]) {
          const call: ToolCall = {
            id: `call_${callIndex++}_${wire.function.name}`,
            name: wire.function.name,
            args: wire.function.arguments || {},
          };
          yield { type: 'tool_call', call } as StreamEvent;
        }
      }
      if (chunk?.error) throw new ProviderError(`ollama: ${chunk.error}`, 'ollama');
      if (chunk?.done) usage = { input: chunk.prompt_eval_count || 0, output: chunk.eval_count || 0 };
      // generation speed as Ollama measures it (eval_duration is in ns),
      // excluding model load and prompt prefill
      if (chunk?.done && chunk.eval_count && chunk.eval_duration) {
        tokensPerSecond = Math.round(chunk.eval_count / (chunk.eval_duration / 1e9));
      }
    })();

    for await (const value of response.chunks) {
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        yield* await handleLine(line);
      }
    }
    if (buffer.trim()) yield* await handleLine(buffer.trim());

    if (tokensPerSecond) this.lastTokensPerSecond = tokensPerSecond;
    yield { type: 'end', tokensPerSecond: tokensPerSecond || undefined, usage };
  }

  async listModels(): Promise<string[]> {
    try {
      const response = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return [];
      const parsed = await response.json();
      return (parsed?.models || [])
        .map((m: any) => String(m.name || ''))
        .filter((name: string) => name)
        .sort();
    } catch {
      return [];
    }
  }

  async health(): Promise<string> {
    try {
      const response = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return `HTTP ${response.status}`;
      const parsed = await response.json();
      const names = (parsed?.models || []).map((m: any) => m.name).slice(0, 8);
      return `ollama live at ${this.baseUrl}  models: ${names.join(', ') || 'none pulled yet'}`;
    } catch {
      return `unreachable - start with: ollama serve`;
    }
  }
}
