// What makes tools easy for a model: useful errors, forgiving input, nothing cut silently.
import { test } from 'node:test';
import { clipCells } from '../src/ui.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { runAgentLoop, type RenderEvent } from '../src/agent.ts';
import { listInstallable } from '../src/plugins/install.ts';
import { OllamaProvider } from '../src/providers/ollama.ts';
import { bashTool, defaultShell, modelShell } from '../src/tools/bash.ts';
import { editTool, readTool } from '../src/tools/files.ts';
import { globTool, globToRegExp, grepTool } from '../src/tools/globgrep.ts';
import { buildToolRegistry } from '../src/tools/index.ts';
import { htmlToText, readTodos, taskTool, todoTool } from '../src/tools/misc.ts';
import type { ChatMessage, Provider, StreamEvent, ToolCall, ToolContext, ToolDef } from '../src/types.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ardan-quality-'));
const ctx: ToolContext = { workdir: dir, sessionId: 't', signal: new AbortController().signal, state: new Map() };
const put = (name: string, text: string): string => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
  return name;
};
const get = (name: string): string => fs.readFileSync(path.join(dir, name), 'utf8');
const edit = (file_path: string, old_string: string, new_string: string, replace_all = false) => editTool().run({ file_path, old_string, new_string, replace_all }, ctx);

test('Read: a long file comes in parts that join up exactly', async () => {
  const lines = Array.from({ length: 3000 }, (_, index) => `line ${index + 1} ${'x'.repeat(index % 50)}`);
  put('long.txt', lines.join('\n'));
  const seen: string[] = [];
  for (let offset = 1, parts = 0; offset; parts++) {
    assert.ok(parts < 20);
    const { output } = await readTool().run({ file_path: 'long.txt', offset }, ctx);
    assert.ok(output.length < 30_000, 'never cut by the agent loop');
    seen.push(...[...output.matchAll(/^ *\d+→(.*)$/gm)].map((match) => match[1]));
    offset = Number(/continue with offset=(\d+)/.exec(output)?.[1] || 0);
  }
  assert.deepEqual(seen, lines);
  put('src/deep/thing.ts', 'x');
  assert.match((await readTool().run({ file_path: 'thing.ts' }, ctx)).output, /Did you mean src\/deep\/thing\.ts/);
  assert.match((await readTool().run({ file_path: 'src' }, ctx)).output, /is a folder/);
  put('pic.bin', 'a\0b');
  assert.equal((await readTool().run({ file_path: 'pic.bin' }, ctx)).ok, false);
});

test('Edit: wrong indentation or copied line numbers still land, at the right depth', async () => {
  put('a.py', 'def f():\r\n    if x:\r\n        a = 1\r\n        b = 2\r\n');
  const outcome = await edit('a.py', 'a = 1\nb = 2', 'a = 1\nif y:\n    b = 3');
  assert.equal(outcome.ok, true, outcome.output);
  assert.equal(get('a.py'), 'def f():\r\n    if x:\r\n        a = 1\r\n        if y:\r\n            b = 3\r\n');
  assert.match(outcome.output, /4→        if y:/, 'shows the new state');
  await edit('a.py', '     3→        a = 1\n', '     3→        a = 9\n');
  assert.match(get('a.py'), /\r\n        a = 9\r\n        if y:/);
});

test('Edit: refuses what it cannot place, and never touches the file then', async () => {
  const text = 'if (a) {\n  go();\n}\nif (b) {\n    go();\n}\n';
  put('b.js', text);
  assert.equal((await edit('b.js', ' go();', ' stop();')).ok, false, 'two places');
  assert.equal((await edit('b.js', '', 'x', true)).ok, false, 'empty search text');
  // the lines match, but no single shift explains both depths
  assert.equal((await edit('b.js', 'if (a) {\n      go();\n}', 'x')).ok, false);
  const missing = await edit('b.js', 'if (a) {\n  gone();\n}', 'x');
  assert.match(missing.output, /closest place[\s\S]*1→if \(a\) \{/);
  assert.equal(get('b.js'), text);
});

test('Grep and Glob: filters, context, indentation, braces, literal brackets', async () => {
  put('app/[id]/page.tsx', 'function Page() {\n    return needle;\n}\n');
  put('app/other.py', 'needle\n');
  put('.github/workflows/ci.yml', 'needle: 1\n');
  const grep = async (args: object) => (await grepTool().run({ pattern: 'needle', ...args }, ctx)).output;
  assert.equal(await grep({ glob: '*.tsx' }), 'app/[id]/page.tsx:2:     return needle;');
  assert.equal(await grep({ glob: 'app/**/*.tsx', context: 1 }), 'app/[id]/page.tsx:1: function Page() {\napp/[id]/page.tsx:2:     return needle;\napp/[id]/page.tsx:3: }');
  assert.deepEqual((await grep({ files_only: true })).split('\n').sort(), ['.github/workflows/ci.yml', 'app/[id]/page.tsx', 'app/other.py']);
  assert.equal((await globTool().run({ pattern: 'app/[id]/*.{ts,tsx}' }, ctx)).output, 'app/[id]/page.tsx');
  assert.equal((await globTool().run({ pattern: '*.py', path: 'app' }, ctx)).output, 'app/other.py');
  assert.doesNotMatch('src/foox.ts', globToRegExp('src/**/x.ts'));
});

test('web pages keep headings, lists, links and code', () => {
  const text = htmlToText('<nav>menu</nav><h2>Use &amp; run</h2><p>See <a href="/doc">the <b>docs</b></a>&#x21;</p><ul><li>one</li><li>two</li></ul><pre><code>if (a &lt; b) {\n  go();\n}</code></pre><script>bad()</script>', 'https://x.dev/a');
  assert.equal(text, '## Use & run\n\nSee [the docs](https://x.dev/doc)!\n\n- one\n- two\n\n```\nif (a < b) {\n  go();\n}\n```');
});

test('the catalog has no duplicates and stays small', async () => {
  const tools = buildToolRegistry(async () => '');
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
  assert.ok(!tools.some((tool) => tool.name === 'Skill'), 'no skills, no Skill tool');
  assert.ok(JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))).length / 4 < 3400);
  await todoTool().run({ todos: [{ content: 'one', status: 'completed' }, { content: 'two', status: 'nonsense' }] }, ctx);
  assert.deepEqual(readTodos(dir).map((item) => item.status), ['completed', 'pending']);
});

test('Bash on Windows uses the bash that comes with Git, never WSL', { skip: process.platform !== 'win32' }, async () => {
  const { shell } = modelShell();
  assert.ok(shell === 'cmd.exe' || /[\\/]bin[\\/]bash\.exe$/.test(shell), shell);
  assert.doesNotMatch(shell, /system32/i);
  assert.equal(defaultShell().shell, 'cmd.exe', 'what the user types keeps its shell');
  const outcome = await bashTool().run({ command: 'echo a > nul && echo b 2>NUL && echo "x > nullable"' }, ctx);
  assert.match(outcome.output, /b\s+x > nullable/);
  assert.ok(!fs.readdirSync(dir).some((name) => name.toLowerCase() === 'nul'), 'no file named nul');
});

/* --------------------------------------------------------- agent loop */

function scripted(turns: Array<Array<Omit<ToolCall, 'id'>>>): Provider {
  let turn = 0;
  return {
    name: 'fake', model: 'm', label: 'fake',
    async *stream(): AsyncGenerator<StreamEvent> {
      for (const [index, call] of (turns[turn++] || []).entries()) yield { type: 'tool_call', call: { id: `c${turn}_${index}`, ...call } };
      yield { type: 'text', text: 'done' };
      yield { type: 'end' };
    },
  };
}
const loop = (provider: Provider, tools: ToolDef[], history: ChatMessage[], events: RenderEvent[] = [], signal?: AbortSignal) => runAgentLoop({
  provider, tools, history, input: 'go', workdir: dir, permissionGate: async () => true, onEvent: (event) => events.push(event), signal,
});

test('sub-agents asked for together run together, and answer in the order asked', async () => {
  let running = 0;
  let most = 0;
  const task = taskTool(async ({ prompt }) => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, prompt === 'slow' ? 80 : 20));
    running--;
    if (prompt === 'broken') throw new Error('no luck');
    return `report ${prompt}`;
  }, []);
  const call = (prompt: string) => ({ name: 'Task', args: { description: prompt, prompt } });
  const history: ChatMessage[] = [];
  const events: RenderEvent[] = [];
  await loop(scripted([[call('slow'), call('broken'), call('quick')]]), [task], history, events);
  assert.equal(most, 3);
  const results = history.filter((message) => message.role === 'tool');
  assert.deepEqual(results.map((message) => message.toolCallId), ['c1_0', 'c1_1', 'c1_2']);
  assert.match(results[0].content, /report slow/);
  assert.match(results[1].content, /ERROR.*no luck/);
  assert.match(results[2].content, /report quick/);
  assert.match(events.filter((event) => event.type === 'tool_result').at(-1)!.result!, /slow/, 'each result is shown as it arrives, with its name');
});

test('interrupting several sub-agents still leaves a result for every call', async () => {
  const controller = new AbortController();
  const task = taskTool(() => new Promise(() => undefined), []);
  const history: ChatMessage[] = [];
  setTimeout(() => controller.abort(), 30);
  const call = { name: 'Task', args: { description: 'x', prompt: 'x' } };
  const result = await loop(scripted([Array(7).fill(call)]), [task], history, [], controller.signal);
  assert.equal(result.aborted, true);
  assert.equal(history.filter((message) => message.role === 'tool').length, 7);
});

test('arguments sent as text are understood, and a stuck model is told so', async () => {
  const seen: unknown[] = [];
  const tool = { name: 'Thing', description: '', permission: 'auto', parameters: { type: 'object', properties: { list: { type: 'array' }, n: { type: 'number' }, flag: { type: 'boolean' }, text: { type: 'string' } } },
    run: async (args: unknown) => (seen.push(args), { ok: true, output: 'same' }), renderCall: () => '', renderResult: () => ({ ok: true, text: '' }) } as unknown as ToolDef;
  const call = { name: 'thing', args: { list: '["a"]', n: '3', flag: 'False', text: '42' } };
  const history: ChatMessage[] = [];
  await loop(scripted([[call], [call], [call]]), [tool], history);
  assert.deepEqual(seen[0], { list: ['a'], n: 3, flag: false, text: '42' });
  const results = history.filter((message) => message.role === 'tool').map((message) => message.content);
  assert.doesNotMatch(results[1], /in a row/);
  assert.match(results[2], /3 times in a row/);
});

test('an Ollama model without tool support gets the tools explained instead', async () => {
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk)).on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      if (body.tools) return void res.writeHead(400).end('{"error":"registry.ollama.ai/library/gemma:2b does not support tools"}');
      const used = body.messages.some((message: any) => message.content.startsWith('[tool result]'));
      res.end(`${JSON.stringify({ message: { content: used ? 'All good' : '{"name": "Read", "arguments": {"file_path": "hello.txt"}}' } })}\n{"done":true}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  put('hello.txt', 'hi there');
  try {
    const provider = new OllamaProvider({ name: 'ollama', model: 'gemma:2b' } as any, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const result = await loop(provider, [readTool()], [{ role: 'system', content: 'S' }]);
    assert.equal(result.text, 'All good');
    assert.equal(bodies.filter((body) => body.tools).length, 1, 'asked natively only once');
    assert.match(bodies[1].messages[0].content, /^S[\s\S]*file_path \(string, required\)/);
    assert.match(bodies[2].messages.at(-1).content, /hi there/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('rows of the live area are cut by screen width, not by characters', () => {
  assert.equal(clipCells('short', 10), 'short');
  assert.equal(clipCells('日本語テスト', 7), '日本語…');
  assert.equal(clipCells('abcdefgh', 5), 'abcd…');
});

test('a no with an explanation reaches the model', async () => {
  const seen: string[] = [];
  const tool: any = { name: 'Bash', description: '', permission: 'bash', parameters: { type: 'object', properties: {} }, run: async () => assert.fail('must not run'), renderCall: () => 'Bash(x)', renderResult: (outcome: any) => ({ ok: outcome.ok, text: outcome.output }) };
  let turn = 0;
  const provider: any = { name: 'x', model: 'm', async *stream() {
    if (!turn++) yield { type: 'tool_call', call: { id: 'a', name: 'Bash', args: {} } };
    else yield { type: 'text', text: 'ok' };
  } };
  await runAgentLoop({ provider, tools: [tool], history: [], input: 'go', workdir: '.', permissionGate: async () => 'use npm ci', onEvent: () => {}, onToolResult: ({ outcome }) => seen.push(outcome.output), signal: new AbortController().signal });
  assert.deepEqual(seen, ['The user said no, and wants this instead: use npm ci']);
});

test('a source lists all of it and each part, ready to install', async () => {
  const skill = (name: string) => put(`pack/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: does ${name}\n---\nx`);
  skill('one');
  skill('two');
  const source = path.join(dir, 'pack');
  const parts = await listInstallable(source);
  assert.deepEqual(parts.map((part) => [part.name, part.hint]), [['All of it', 'skills: one, two'], ['skills/one', 'does one'], ['skills/two', 'does two']]);
  assert.equal(path.resolve(parts[1].source), path.join(source, 'skills', 'one'));
});
