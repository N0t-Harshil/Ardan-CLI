// OpenAI Responses API adapter. OpenAI's current models only call tools while
// reasoning through this API; Chat Completions stays for compatible servers.
import { loadImages } from '../images.ts';
import { ProviderError } from '../types.ts';
import type { ChatMessage, StreamEvent, ToolDef, Usage } from '../types.ts';
import { OpenAICompatProvider } from './openai.ts';
import { streamSse } from './sse.ts';

/** Models that tell a progress note from the final answer by its `phase`. */
const HAS_PHASES = /^gpt-(5\.[4-9]|[6-9])/;

function toInput(messages: ChatMessage[], model: string): object[] {
  const lastPrompt = messages.findLastIndex((m) => m.role === 'user');
  return messages.flatMap((msg, index): object[] => {
    if (msg.role === 'system') return [];
    if (msg.role === 'tool') {
      return [{ type: 'function_call_output', call_id: msg.toolCallId || '', output: msg.content || '' }];
    }
    if (msg.role === 'assistant') {
      const calls = (msg.toolCalls || []).map((call) => ({
        type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args),
      }));
      const reasoning = index > lastPrompt ? (msg.thinking || []).filter((block) => block.type === 'reasoning') : [];
      const phase = HAS_PHASES.test(model) ? { phase: calls.length ? 'commentary' : 'final_answer' } : {};
      return [...reasoning, ...(msg.content ? [{ role: 'assistant', content: msg.content, ...phase }] : []), ...calls];
    }
    const images = loadImages(msg.images).map((image) => ({ type: 'input_image', image_url: `data:${image.type};base64,${image.data}` }));
    return [{ role: 'user', content: [{ type: 'input_text', text: msg.content }, ...images] }];
  });
}

export class OpenAIResponsesProvider extends OpenAICompatProvider {
  override async *stream(messages: ChatMessage[], tools: ToolDef[], signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: this.model,
      instructions: messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n') || undefined,
      input: toInput(messages, this.model),
      stream: true,
      store: false, // the conversation lives on this machine, not on OpenAI's servers
      max_output_tokens: this.maxTokens,
    };
    if (this.reasoningEffort) body.reasoning = { effort: this.reasoningEffort };
    if (tools.length) {
      body.tools = tools.map((tool) => ({
        type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false,
      }));
    }

    const response = await this.post('/responses', body, signal);
    let usage: Usage | undefined;
    let finished = false;
    for await (const payload of streamSse(response)) {
      let event: any;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }
      switch (event?.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          yield { type: 'text', text: event.delta };
          break;
        case 'response.output_item.done': {
          const { item } = event;
          if (item?.type === 'reasoning') yield { type: 'thinking_block', block: item };
          if (item?.type === 'function_call') {
            let args: Record<string, unknown>;
            try {
              args = item.arguments ? JSON.parse(item.arguments) : {};
            } catch {
              args = { _raw: item.arguments };
            }
            yield { type: 'tool_call', call: { id: item.call_id, name: item.name, args } };
          }
          break;
        }
        case 'error':
        case 'response.failed':
          throw new ProviderError(event.response?.error?.message || event.message || event.error?.message || 'the request failed', this.name);
        case 'response.completed':
        case 'response.incomplete': {
          finished = true;
          const counts = event.response?.usage;
          if (counts) usage = { input: counts.input_tokens || 0, output: counts.output_tokens || 0 };
          const reason = event.response?.incomplete_details?.reason;
          if (reason) yield { type: 'text', text: `\n[truncated: ${reason}]` };
          break;
        }
        default:
          break;
      }
    }
    if (!finished) throw new ProviderError('the connection closed before the answer was complete', this.name);
    yield { type: 'end', usage };
  }
}
