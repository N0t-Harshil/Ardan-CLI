// What current models require on the wire, checked against a recorded fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProvider, ollamaModel } from '../src/config.ts';
import type { ChatMessage, Settings, StreamEvent, ToolCall } from '../src/types.ts';

const settings = (extra: Partial<Settings> = {}): Settings => ({
  defaultProvider: '', permissions: 'ask', maxTurns: 5,
  providers: Object.fromEntries(['anthropic', 'openai', 'gemini', 'deepseek'].map((name) => [name, { type: 'openai', apiKey: 'k' }])),
  ...extra,
});
const SAVED = ['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'ARDAN_MODEL', 'OLLAMA_BASE_URL', 'ARDAN_OLLAMA_BASE_URL'];
for (const name of SAVED) delete process.env[name];

/** Sends `messages` and returns the request and what came back. */
async function exchange(provider: string, reply: object[], messages: ChatMessage[], extra?: Partial<Settings>) {
  const original = globalThis.fetch;
  let url = '';
  let body: any;
  globalThis.fetch = (async (target: string, init: RequestInit) => {
    url = String(target);
    body = JSON.parse(String(init.body));
    return new Response(reply.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
  }) as typeof fetch;
  const events: StreamEvent[] = [];
  try {
    for await (const event of createProvider(provider, undefined, settings(extra)).stream(messages, [], new AbortController().signal)) events.push(event);
  } finally {
    globalThis.fetch = original;
  }
  return { url, body, events };
}

const step = (extra: Partial<ChatMessage> = {}, calls: ToolCall[] = [{ id: 'c1', name: 'Read', args: { path: 'a' } }]): ChatMessage[] => [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'q' },
  { role: 'assistant', content: 'looking', toolCalls: calls, ...extra },
  ...calls.map((call): ChatMessage => ({ role: 'tool', toolCallId: call.id, content: `result ${call.id}` })),
];

test('OpenAI: Responses API with replayed reasoning, tool calls and usage', async () => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'x' };
  const { url, body, events } = await exchange('openai', [
    { type: 'response.output_item.done', item: reasoning },
    { type: 'response.output_text.delta', delta: 'hi' },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c2', name: 'Read', arguments: '{"path":"b"}' } },
    { type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 2 } } },
  ], step({ thinking: [reasoning, { type: 'thinking', signature: 'from another provider' }] }));
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(body.store, false);
  assert.equal(body.instructions, 'sys');
  assert.deepEqual(body.input.map((item: any) => item.type || item.role), ['user', 'reasoning', 'assistant', 'function_call', 'function_call_output']);
  assert.deepEqual(events.map((event) => event.type), ['thinking_block', 'text', 'tool_call', 'end']);
  assert.deepEqual((events[2] as any).call, { id: 'c2', name: 'Read', args: { path: 'b' } });
  assert.deepEqual((events[3] as any).usage, { input: 9, output: 2 });
});

test('OpenAI: a stream that stops half way or fails is an error, not an answer', async () => {
  const text = { type: 'response.output_text.delta', delta: 'hi' };
  await assert.rejects(exchange('openai', [text], step()), /closed before/);
  await assert.rejects(exchange('openai', [text, { type: 'response.failed', response: { error: { message: 'overloaded' } } }], step()), /overloaded/);
});

test('Gemini: signatures go back unchanged and parallel results share one turn', async () => {
  const calls = [{ id: 'g1', name: 'Read', args: {}, signature: 'SIG' }, { id: 'g2', name: 'Read', args: {} }];
  const { body, events } = await exchange('gemini', [
    { candidates: [{ content: { parts: [{ functionCall: { id: 'g3', name: 'Read', args: {} }, thoughtSignature: 'NEW' }] } }] },
  ], step({}, calls));
  const [, model, results] = body.contents;
  assert.equal(body.contents.length, 3);
  assert.deepEqual(model.parts.slice(1).map((part: any) => part.thoughtSignature), ['SIG', undefined]);
  assert.deepEqual(results.parts.map((part: any) => part.functionResponse.id), ['g1', 'g2']);
  assert.equal(body.generationConfig.temperature, undefined);
  assert.equal((events[0] as any).call.signature, 'NEW');
  // a call made by another provider has none
  const other = await exchange('gemini', [], step());
  assert.equal(other.body.contents[1].parts[1].thoughtSignature, 'skip_thought_signature_validator');
});

test('DeepSeek: thinks only when asked to, and then gets its reasoning back', async () => {
  const quiet = await exchange('deepseek', [], step());
  assert.equal(quiet.body.thinking.type, 'disabled');
  assert.equal('reasoning_content' in quiet.body.messages[2], false);
  const { body, events } = await exchange('deepseek', [{ choices: [{ delta: { reasoning_content: 'hm' } }] }],
    step({ thinking: [{ type: 'reasoning_content', text: 'why' }] }), { reasoningEffort: 'high' });
  assert.equal(body.thinking.type, 'enabled');
  assert.equal(body.messages[2].reasoning_content, 'why');
  assert.deepEqual((events[1] as any).block, { type: 'reasoning_content', text: 'hm' });
});

test('Claude: caches the conversation, takes an effort level, ignores foreign reasoning', async () => {
  const { body } = await exchange('anthropic', [], step({ thinking: [{ type: 'reasoning' }, { type: 'thinking', signature: 's' }] }), { reasoningEffort: 'low' });
  assert.deepEqual(body.cache_control, { type: 'ephemeral' });
  assert.deepEqual(body.output_config, { effort: 'low' });
  assert.equal(body.max_tokens, 16_000);
  assert.deepEqual(body.messages[1].content.map((block: any) => block.type), ['thinking', 'text', 'tool_use']);
  const gateway = await exchange('anthropic', [], step(), { providers: { anthropic: { type: 'openai', apiKey: 'k', apiBase: 'https://llm.example.com' } } });
  assert.equal(gateway.body.cache_control, undefined);
});

test('Ollama: falls back to a model that is installed', async () => {
  const original = globalThis.fetch;
  const installed = async (...names: string[]) => {
    globalThis.fetch = (async () => Response.json({ models: names.map((name) => ({ name })) })) as typeof fetch;
    try {
      return await ollamaModel(settings());
    } finally {
      globalThis.fetch = original;
    }
  };
  assert.equal(await installed('llama3.2:3b', 'qwen2.5-coder:14b'), 'qwen2.5-coder:14b');
  assert.equal(await installed('nomic-embed-text:latest', 'llama3.2:3b', 'deepseek-coder:6.7b'), 'deepseek-coder:6.7b');
  assert.equal(await installed('nomic-embed-text:latest', 'llama3.2:3b'), 'llama3.2:3b');
  assert.equal(await installed(), 'qwen2.5-coder:14b');
});
