// Regressions found by driving the real CLI: interactive input, resume,
// permissions, interrupts, provider streaming and failover.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { runAgentLoop } from '../src/agent.ts';
import { createSessionProvider, loadSettings, updateSettings } from '../src/config.ts';
import { AnthropicProvider } from '../src/providers/anthropic.ts';
import { FailoverProvider } from '../src/providers/index.ts';
import { defaultShell, spawnManagedTask } from '../src/tools/bash.ts';
import { editTool, readTool, restoreFileHistoryAt, writeTool } from '../src/tools/files.ts';
import { checkRules, previewCall } from '../src/permissions.ts';
import { bashTool } from '../src/tools/bash.ts';
import { repoMapTool } from '../src/tools/inspect.ts';
import { grepTool } from '../src/tools/globgrep.ts';
import { fileMentions } from '../src/repl.ts';
import { SessionStore } from '../src/session.ts';
import type { ChatMessage, Provider, Settings, StreamEvent, ToolContext, ToolDef } from '../src/types.ts';

const root = path.resolve(import.meta.dirname, '..');
const tmpDir = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `ardan-${name}-`));
const context = (workdir: string): ToolContext => ({
  workdir, sessionId: 't', signal: new AbortController().signal, state: new Map(),
});

type Reply = { status?: number; text?: string; tool?: [string, object] };

/** Runs the CLI against a model that plays back `replies`. */
async function cli(opts: {
  replies: Reply[]; args?: string[]; workdir?: string; configDir?: string;
  settings?: object; input?: string; ttyLines?: string[];
  /** Run the full-screen UI: wait for each text, then send the keys. */
  /** Runs while the fake API is still up. */
  after?: (ardan: (...args: string[]) => Promise<{ code: number | null; output: string }>) => Promise<void>;
  screen?: Array<[waitFor: string, keys: string]>;
}) {
  const workdir = opts.workdir || tmpDir('work');
  const configDir = opts.configDir || tmpDir('cfg');
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push(JSON.parse(body));
      const reply = opts.replies[requests.length - 1] || { text: 'done' };
      if (reply.status) {
        res.writeHead(reply.status);
        res.end('{"error":{"message":"no"}}');
        return;
      }
      const delta = reply.tool
        ? { tool_calls: [{ index: 0, id: `c${requests.length}`, function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) } }] }
        : { content: reply.text };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  if (opts.settings) fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(opts.settings));
  const env: NodeJS.ProcessEnv = {
    ...process.env, OPENAI_API_KEY: 'k', OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    ARDAN_CONFIG_DIR: configDir, ARDAN_DISABLE_CRON: '1', NO_COLOR: '1',
  };
  delete env.ARDAN_PERMISSIONS;
  delete env.ARDAN_MAX_TURNS;
  // pretend stdin is a terminal so the interactive loop runs over a pipe
  const fakeTty = 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})';
  const fakeScreen = `${fakeTty};Object.assign(process.stdout,{isTTY:true,columns:80,rows:24})`;
  const child = spawn(process.execPath, [
    ...(opts.screen ? ['--import', fakeScreen] : []),
    ...(opts.ttyLines ? ['--import', fakeTty] : []),
    path.join(root, 'bin', 'ardan.js'), '-p', 'openai', '-m', 'm', '--cwd', workdir, ...(opts.args || []),
  ], { env });
  let output = '';
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const pending = [...(opts.ttyLines || [])];
  let prompts = 0;
  const onData = (chunk: Buffer) => {
    output += chunk;
    const seen = output.split(/❯ |\[n\] no /).length - 1;
    while (prompts < seen && pending.length) {
      prompts++;
      child.stdin.write(`${pending.shift()}\n`);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  let from = 0;
  const steps = [...(opts.screen || [])];
  child.stdout.on('data', () => {
    while (steps.length) {
      const at = output.indexOf(steps[0][0], from);
      if (at === -1) return;
      from = at + steps[0][0].length;
      child.stdin.write(steps.shift()![1]);
    }
  });
  if (!opts.ttyLines && !opts.screen) child.stdin.end(opts.input || '');
  const timer = setTimeout(() => child.kill(), opts.screen ? 9_000 : 20_000);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  await opts.after?.((...args) => new Promise((resolve) => {
    const other = spawn(process.execPath, [path.join(root, 'bin', 'ardan.js'), ...args], { env });
    let text = '';
    other.stdout.on('data', (chunk) => (text += chunk));
    other.stderr.on('data', (chunk) => (text += chunk));
    other.on('close', (exit) => resolve({ code: exit, output: text }));
  }));
  server.close();
  return { code, output, stdout, requests, workdir, configDir };
}

test('interactive session survives its first line and honors permission answers', async () => {
  const run = await cli({
    replies: [{ tool: ['Write', { file_path: 'yes.txt', content: '1' }] }, { text: 'one' }, { tool: ['Write', { file_path: 'no.txt', content: '1' }] }, { text: 'two' }],
    ttyLines: ['first', 'y', 'second', 'n', '/exit'],
  });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.requests.length, 4, run.output);
  assert.equal(fs.existsSync(path.join(run.workdir, 'yes.txt')), true);
  assert.equal(fs.existsSync(path.join(run.workdir, 'no.txt')), false);
});

test('full-screen UI: keys typed before a permission question is readable do not answer it', async () => {
  const write = (file: string): Reply => ({ tool: ['Write', { file_path: file, content: '1' }] });
  const screen: Array<[string, string]> = [['shift+tab', 'go\r'], ['Allow this?', 'y\r']];
  const early = cli({ replies: [write('early.txt')], screen });
  // nothing answers that question, so the run ends with the harness timeout unless it was approved
  const denied = cli({ replies: [write('a.txt'), { text: 'bye' }], screen: [['shift+tab', '/exi\r']] });
  assert.equal((await denied).code, 0); // Enter ran the highlighted /exit
  const run = await early;
  assert.equal(fs.existsSync(path.join(run.workdir, 'early.txt')), false, run.output);
});

test('full-screen UI: a message typed during a turn is sent after it; Esc interrupts', async () => {
  const run = await cli({
    replies: [{ tool: ['Sleep', { seconds: 1 }] }, { text: 'first done' }, { text: 'second done' }, { tool: ['Sleep', { seconds: 60 }] }],
    screen: [['shift+tab', 'go\r'], ['Sleep(1)', 'and this\r'], ['second done', ''], ['shift+tab', 'long one\r'], ['Sleep(60)', '\x1b'], ['interrupted', ''], ['shift+tab', '/exit\r']],
  });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.requests[2].messages.at(-1).content, 'and this');
  assert.equal(run.requests.length, 4);
});

test('--continue sends earlier prompts and /rewind keeps the system prompt', async () => {
  const first = await cli({ replies: [{ text: 'hi' }], args: ['first prompt'] });
  const run = await cli({
    replies: [{ text: 'a' }, { text: 'b' }], args: ['--continue'], input: 'second\n/rewind 1\nthird\n',
    workdir: first.workdir, configDir: first.configDir,
  });
  assert.deepEqual(run.requests[0].messages.slice(1).map((m: any) => m.content), ['first prompt', 'hi', 'second']);
  assert.equal(run.requests[1].messages[0].role, 'system');
  assert.deepEqual(run.requests[1].messages.slice(1).map((m: any) => m.content), ['first prompt', 'hi', 'third']);
});

test('/diff works after an edit; maxTurns from settings stops the loop with exit code 1', async () => {
  const workdir = tmpDir('diff');
  const diff = await cli({ replies: [{ tool: ['Write', { file_path: 'a.txt', content: 'x' }] }], args: ['--yes'], input: 'go\n/diff\n!echo still-here\n', workdir });
  assert.equal(diff.code, 0, diff.output);
  assert.match(diff.output, /a\.txt[\s\S]*still-here/);
  const capped = await cli({ replies: Array(5).fill({ tool: ['ListDir', {}] }), args: ['go'], settings: { maxTurns: 2 } });
  assert.equal(capped.requests.length, 2);
  assert.equal(capped.code, 1);
  assert.match(capped.output, /stopped after 2 steps/);
});

test('a custom sub-agent cannot write without permission', async () => {
  const workdir = tmpDir('sub');
  fs.mkdirSync(path.join(workdir, '.ardan', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(workdir, '.ardan', 'agents', 'w.md'), '---\nname: w\ntools: Write\n---\nx');
  await cli({
    replies: [{ tool: ['Task', { description: 'd', prompt: 'p', subagent: 'w' }] }, { tool: ['Write', { file_path: 'x.txt', content: '1' }] }],
    args: ['go'], workdir,
  });
  assert.equal(fs.existsSync(path.join(workdir, 'x.txt')), false);
});

test('/compact summarizes older turns, /cost adds up real usage, --fork leaves the original alone', async () => {
  const first = await cli({
    replies: [{ text: 'one' }, { text: 'two' }, { text: 'SUMMARY' }, { text: 'three' }],
    input: 'first\nsecond\n/compact\nthird\n/cost\n',
  });
  assert.match(first.requests[2].messages[1].content, /user: first\nassistant: one/);
  assert.deepEqual(first.requests[3].messages.slice(1).map((m: any) => m.content), ['[summary of older work] SUMMARY', 'second', 'two', 'third']);
  assert.match(first.output, /openai\/m {2}4 requests {2}in 4,000 {2}out 20 tokens/);
  const projects = path.join(first.configDir, 'projects');
  const dir = path.join(projects, fs.readdirSync(projects)[0]);
  const original = path.join(dir, fs.readdirSync(dir)[0]);
  const before = fs.readFileSync(original, 'utf8');
  const fork = await cli({ replies: [{ text: 'x' }], args: ['--continue', '--fork', 'fourth'], workdir: first.workdir, configDir: first.configDir });
  assert.ok(fork.requests[0].messages.some((m: any) => m.content === 'third'));
  assert.equal(fs.readFileSync(original, 'utf8'), before);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('a failed /compact changes nothing', async () => {
  const run = await cli({ replies: [{ text: 'one' }, { text: 'two' }, { text: ' ' }, { text: 'x' }], input: 'first\nsecond\n/compact\nthird\n' });
  assert.match(run.output, /nothing was changed/);
  assert.equal(run.requests[3].messages[1].content, 'first');
});

test('agentRouting sends a sub-agent to another model', async () => {
  const run = await cli({ replies: [{ tool: ['Task', { description: 'd', prompt: 'p' }] }], args: ['go'], settings: { agentRouting: { default: 'openai/cheap' } } });
  assert.deepEqual(run.requests.map((r) => r.model), ['m', 'cheap', 'm']);
});

test('--check feeds failures back until they pass, and fails the run when they do not', async () => {
  const check = 'node check.js';
  const make = () => {
    const workdir = tmpDir('check');
    fs.writeFileSync(path.join(workdir, 'check.js'), 'const v = require("fs").readFileSync("v.txt", "utf8"); if (v !== "good") { console.log("got " + v); process.exit(1); }');
    return workdir;
  };
  const write = (content: string): Reply => ({ tool: ['Write', { file_path: 'v.txt', content }] });
  const fixed = await cli({ replies: [write('bad'), { text: 'done' }, write('good'), { text: 'fixed' }], args: ['--yes', '--check', check, 'go'], workdir: make() });
  assert.equal(fixed.code, 0, fixed.output);
  assert.match(fixed.requests[2].messages.at(-1).content, /automatic check[\s\S]*got bad/);
  const gaveUp = await cli({ replies: [write('bad'), { text: 'all good!' }, { text: 'it works, trust me' }], args: ['--yes', '--check', check, 'go'], workdir: make() });
  assert.equal(gaveUp.code, 1);
  assert.equal(gaveUp.requests.length, 3);
});

test('--json prints exactly one JSON document on stdout', async () => {
  const run = await cli({ replies: [{ tool: ['Write', { file_path: 'a.txt', content: 'x' }] }, { text: 'ok then' }], args: ['--yes', '--json', 'go'] });
  const { session, ...result } = JSON.parse(run.stdout);
  assert.ok(session);
  assert.deepEqual(result, { ok: true, text: 'ok then', files: ['a.txt'], usage: { input: 2000, output: 10 } });
});

test('deny rules beat --yes; a full context is summarized before the next prompt; AGENTS.md is read', async () => {
  const workdir = tmpDir('rules');
  fs.writeFileSync(path.join(workdir, '.env'), 'SECRET');
  fs.writeFileSync(path.join(workdir, 'AGENTS.md'), 'use tabs please');
  const run = await cli({
    replies: [{ tool: ['Read', { file_path: '.env' }] }, { text: 'one' }, { text: 'two' }, { text: 'SUMMARY' }, { text: 'three' }],
    args: ['--yes'], input: 'first\nsecond\nthird\n', workdir,
    settings: { permissionRules: { deny: ['Read(.env*)'] }, contextTokens: 1200 },
  });
  assert.match(run.requests[0].messages[0].content, /use tabs please/);
  assert.doesNotMatch(JSON.stringify(run.requests), /SECRET/);
  assert.match(run.requests.at(-1).messages[1].content, /summary of older work/);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('images are attached, survive --continue, and are dropped when the model refuses them', async () => {
  const workdir = tmpDir('image');
  fs.writeFileSync(path.join(workdir, 'my shot.png'), PNG);
  const first = await cli({ replies: [{ text: 'a dot' }], args: ['what is @"my shot.png"'], workdir });
  const [, image] = first.requests[0].messages[1].content;
  assert.equal(image.image_url.url, `data:image/png;base64,${PNG.toString('base64')}`);
  const again = await cli({
    replies: [{ status: 400 }, { text: 'ok' }], args: ['--continue'], input: 'and @"my shot.png"?\nnext\n',
    workdir, configDir: first.configDir,
  });
  assert.equal(JSON.stringify(again.requests[0]).split('data:image').length - 1, 2);
  assert.doesNotMatch(JSON.stringify(again.requests[1]), /data:image/);
  assert.match(again.output, /may not support images/);
});

test('--bg runs a task to the end, and kill stops one', async () => {
  const run = await cli({
    replies: [{ tool: ['Write', { file_path: 'bg.txt', content: '1' }] }, { text: 'bg finished' }, { tool: ['Sleep', { seconds: 60 }] }],
    args: ['--bg', '--name', 'one', '--yes', 'write it'],
    after: async (ardan) => {
      assert.deepEqual(await ardan('wait', 'one', '--timeout', '20s'), { code: 0, output: 'one: done\n' });
      assert.match((await ardan('logs', 'one')).output, /bg finished/);
      await ardan('--bg', '--name', 'two', '-p', 'openai', '-m', 'm', 'sleep');
      assert.equal((await ardan('wait', 'two', '--timeout', '1s')).code, 124);
      assert.equal((await ardan('kill', 'two')).code, 0);
      assert.match((await ardan('ps')).output, /killed +two[\s\S]*done +one/);
      assert.equal((await ardan('kill', 'one')).code, 1);
    },
  });
  assert.equal(run.code, 0, run.output);
  assert.equal(fs.existsSync(path.join(run.workdir, 'bg.txt')), true);
});

/* ------------------------------------------------------------ units */

test('allow rules do not cover chained commands or paths outside the project', () => {
  const rules = { allow: ['Bash(git log *)', 'Bash(npm test && npm run lint)', 'Write(src/*)'], deny: ['Bash(rm *)'] };
  const bash = (command: string) => checkRules(rules, bashTool(), { command }, root);
  assert.equal(bash('git log -5'), 'allow');
  assert.equal(bash('npm test && npm run lint'), 'allow');
  for (const command of ['git log & del x', 'git log $(x)', 'git log > f', 'git log \n x', 'git push']) assert.equal(bash(command), undefined, command);
  assert.equal(bash('git log -1 && rm -rf x'), 'deny');
  assert.equal(checkRules(rules, writeTool(), { file_path: 'src/a/b.ts' }, root), 'allow');
  assert.equal(checkRules(rules, writeTool(), { file_path: 'src/../../x' }, root), undefined);
  assert.equal(checkRules({ deny: ['Read(.env*)'] }, readTool(), { file_path: 'pkg/.ENV.local' }, root), 'deny');
});

test('permission previews show the change and the whole command, without escape codes', () => {
  const dir = tmpDir('preview');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'same\r\nold\r\nend');
  assert.deepEqual(previewCall(writeTool(), { file_path: 'a.txt', content: 'same\nnew\nend' }, dir), ['1   same', '2 - old', '2 + new', '3   end']);
  const edit = { file_path: 'a.txt', old_string: 'old', new_string: 'new\nmore' };
  assert.deepEqual(previewCall(editTool(), edit, dir), ['1   same', '2 - old', '2 + new', '3 + more', '4   end']);
  const long = `echo ${'x'.repeat(100)} && rm important\x1b[2K`;
  const shown = previewCall(bashTool(), { command: long }, dir).join('');
  assert.match(shown, /rm important/);
  assert.equal(shown.includes('\x1b'), false);
});

test('RepoMap ranks the file everything depends on first', async () => {
  const dir = tmpDir('map');
  fs.writeFileSync(path.join(dir, 'aaa.ts'), 'import { sharedHelper } from "./core";\nexport function lonely() { sharedHelper(); }\n');
  fs.writeFileSync(path.join(dir, 'bbb.js'), 'x = sharedHelper()\n');
  fs.writeFileSync(path.join(dir, 'core.ts'), '\nexport function sharedHelper(): void {\n}\n');
  const { output } = await repoMapTool().run({}, context(dir));
  assert.match(output, /Most used source files.*\ncore\.ts\n {2}2: export function sharedHelper\(\): void$/);
});


const scripted = (name: string, turns: Array<StreamEvent[] | Error>): Provider => ({
  name, model: 'm', label: 'test',
  async *stream() {
    const turn = turns.shift() || [];
    if (turn instanceof Error) throw turn;
    yield* turn;
  },
});

test('an interrupted batch still gets one result per call; ids are unique; "false" is false', async () => {
  const controller = new AbortController();
  const seen: unknown[] = [];
  const tool: ToolDef = {
    name: 'T', description: '', permission: 'auto',
    parameters: { type: 'object', properties: { force: { type: 'boolean' } } },
    async run(args) { seen.push(args.force); controller.abort(); return { ok: true, output: '' }; },
    renderCall: () => '', renderResult: (o) => ({ ok: o.ok, text: '' }),
  };
  const history: ChatMessage[] = [];
  const call = { id: 'same', name: 'T', args: { force: 'false' } };
  const result = await runAgentLoop({
    provider: scripted('p', [[{ type: 'tool_call', call }, { type: 'tool_call', call }]]),
    tools: [tool], history, input: 'go', workdir: '.', permissionGate: async () => true, onEvent: () => {}, signal: controller.signal,
  });
  assert.equal(result.aborted, true);
  assert.deepEqual(seen, [false]);
  const ids = history.flatMap((m) => (m.toolCalls || []).map((c) => c.id));
  assert.deepEqual(ids, ['same', 'same_2']);
  assert.deepEqual(history.filter((m) => m.role === 'tool').map((m) => m.toolCallId), ids);
});

test('Edit keeps $ patterns, matches CRLF files, and rewinds after a failed edit', async () => {
  const dir = tmpDir('edit');
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'one\r\ntwo\r\n');
  const ctx = context(dir);
  ctx.state.set('turnIndex', 1);
  await editTool().run({ file_path: 'a.txt', old_string: 'missing', new_string: 'x' }, ctx);
  ctx.state.set('turnIndex', 2);
  await editTool().run({ file_path: 'a.txt', old_string: 'one\ntwo', new_string: "$$1\n$& $'" }, ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), "$$1\r\n$& $'\r\n");
  restoreFileHistoryAt(ctx, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\r\ntwo\r\n');
});

test('Grep searches a single file; quoted programs run through the shell', async () => {
  const dir = tmpDir('misc');
  fs.writeFileSync(path.join(dir, 'a b.js'), 'console.log("got", process.argv[2])\n');
  assert.match((await grepTool().run({ pattern: 'got', path: 'a b.js' }, context(dir))).output, /a b\.js:1:/);
  const { wait } = spawnManagedTask({ ...defaultShell(), command: `"${process.execPath}" "a b.js" "x y"`, ctx: context(dir), timeoutSec: 20 });
  assert.equal((await wait).output.trim(), 'got x y');
});

test('failover answers from the next provider and says so; if all fail the first error wins', async () => {
  const collect = async (provider: Provider) => {
    const events: StreamEvent[] = [];
    for await (const event of provider.stream([], [], new AbortController().signal)) events.push(event);
    return events;
  };
  const events = await collect(new FailoverProvider([
    scripted('a', [new Error('a is down')]), scripted('b', [[{ type: 'text', text: 'hi' }]]),
  ]));
  assert.deepEqual(events.map((e) => e.type), ['notice', 'text']);
  await assert.rejects(collect(new FailoverProvider([scripted('a', [new Error('first')]), scripted('b', [new Error('second')])])), /first/);
});

test('local providers never fail over to the cloud', () => {
  const settings = { maxTokens: 100, providers: { groq: { type: 'openai', apiKey: 'k' }, openai: { type: 'openai', apiKey: 'k', apiBase: 'https://api.openai.com/v1' } } } as unknown as Settings;
  assert.equal(createSessionProvider('ollama', 'm', settings) instanceof FailoverProvider, false);
  assert.equal(createSessionProvider('openai', 'm', settings) instanceof FailoverProvider, true);
});

test('settings: env overrides are not persisted, a broken file is never overwritten', () => {
  const dir = tmpDir('settings');
  const saved = { dir: process.env.ARDAN_CONFIG_DIR, mode: process.env.ARDAN_PERMISSIONS };
  process.env.ARDAN_CONFIG_DIR = dir;
  process.env.ARDAN_PERMISSIONS = 'bypass';
  try {
    assert.equal(loadSettings().permissions, 'bypass');
    updateSettings({ reasoningEffort: 'low' });
    const file = path.join(dir, 'settings.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { reasoningEffort: 'low' });
    fs.writeFileSync(file, '{ broken');
    assert.throws(() => updateSettings({ maxTurns: 1 }), /cannot read/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
  } finally {
    for (const [key, value] of [['ARDAN_CONFIG_DIR', saved.dir], ['ARDAN_PERMISSIONS', saved.mode]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Anthropic: text streams live, thinking is replayed inside a tool loop, new models use adaptive', async () => {
  const bodies: any[] = [];
  let finish = () => {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      const send = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } });
      send({ type: 'content_block_stop', index: 0 });
      send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
      send({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'live' } });
      finish = () => {
        send({ type: 'content_block_stop', index: 1 });
        send({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'Read', input: {} } });
        send({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } });
        send({ type: 'content_block_stop', index: 2 });
        res.end();
      };
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const make = (model: string) => new AnthropicProvider({ name: 'anthropic', model }, 'k', base, { alwaysThinking: true });
  const events: StreamEvent[] = [];
  const signal = new AbortController().signal;
  // the server only finishes once text has arrived, so buffering would hang here
  for await (const event of make('claude-opus-5-6').stream([{ role: 'user', content: 'q' }], [], signal)) {
    events.push(event);
    if (event.type === 'text') finish();
  }
  assert.deepEqual(events.map((e) => e.type), ['thinking', 'thinking_block', 'text', 'tool_call', 'end']);
  assert.equal(bodies[0].thinking.type, 'adaptive');
  const block = { type: 'thinking', thinking: 'hmm', signature: 'sig' };
  assert.deepEqual((events[1] as any).block, block);
  const loop: ChatMessage[] = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'live', toolCalls: [{ id: 't1', name: 'Read', args: {} }], thinking: [block] },
    { role: 'tool', toolCallId: 't1', content: 'r' },
  ];
  for (const messages of [loop, [...loop, { role: 'user', content: 'next' } as ChatMessage]]) {
    for await (const event of make('claude-sonnet-4-5').stream(messages, [], signal)) if (event.type === 'text') finish();
  }
  server.close();
  assert.equal(bodies[1].thinking.type, 'enabled');
  assert.deepEqual(bodies[1].messages[1].content[0], block);
  assert.equal(bodies[2].messages[1].content[0].type, 'text', 'finished turns drop their thinking');
});

test('a mistyped option stops with an error instead of swallowing the task', { timeout: 20_000 }, async () => {
  for (const [args, message] of [[['--plann', 'do it'], /unknown option --plann/], [['do it', '--model'], /--model needs a value/], [['-x', 'do it'], /unknown option -x/]] as const) {
    const result = await cli({ replies: [], args: [...args] });
    assert.equal(result.code, 1);
    assert.match(result.output, message);
    assert.equal(result.requests.length, 0);
  }
});

test('@ finds files anywhere in the project and quotes odd names', () => {
  const dir = tmpDir('mention');
  fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
  for (const file of ['src/deep/user-card.ts', 'src/abuser.ts', 'my notes.md', 'readme.md']) fs.writeFileSync(path.join(dir, file), '');
  assert.deepEqual(fileMentions('user', dir), ['@src/deep/user-card.ts', '@src/abuser.ts']);
  assert.deepEqual(fileMentions('deep/us', dir), ['@src/deep/user-card.ts']);
  assert.deepEqual(fileMentions('src/', dir), ['@src/abuser.ts', '@src/deep/', '@src/deep/user-card.ts']);
  assert.deepEqual(fileMentions('my', dir), ['@"my notes.md"']);
});

test('earlier prompts come back newest first, without messages Ardan sent itself', () => {
  const previous = process.env.ARDAN_CONFIG_DIR;
  process.env.ARDAN_CONFIG_DIR = tmpDir('hist');
  try {
    const store = new SessionStore('/some/project');
    for (const text of ['one', 'two', '[automatic check] fix it', 'one']) store.appendEvent({ type: 'user', text });
    assert.deepEqual(SessionStore.recentPrompts('/some/project'), ['one', 'two']);
    assert.deepEqual(SessionStore.recentPrompts('/other'), []);
  } finally {
    if (previous === undefined) delete process.env.ARDAN_CONFIG_DIR;
    else process.env.ARDAN_CONFIG_DIR = previous;
  }
});
