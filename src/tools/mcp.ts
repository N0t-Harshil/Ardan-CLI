// Minimal MCP client (JSON-RPC 2.0): programs over stdio, web servers over Streamable HTTP.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { ProviderError } from '../types.ts';
import { accessToken, login, safeUrl } from './oauth.ts';
import { streamSse } from '../providers/sse.ts';
import type { McpServerConfig, ToolContext, ToolDef, ToolOutcome } from '../types.ts';

const HANDSHAKE = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'ardan', version: '0.6.0' },
};
/** `npx` may have to download the server first. */
const START_TIMEOUT = 60_000;
const CALL_TIMEOUT = 600_000;

export class McpServer {
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = '';
  private readonly pending = new Map<number, (message: any | null) => void>();
  readonly serverName: string;
  readonly config: McpServerConfig;
  /** Set when the server answered that it wants a login. */
  loginChallenge?: string;
  /** Web servers: what `initialize` answered, repeated on every request. */
  private session: Record<string, string> = {};
  private lastError = '';

  /** What a local server inherits; servers from a project or plugin get no secrets. */
  private readonly inherited: NodeJS.ProcessEnv;

  constructor(serverName: string, config: McpServerConfig, inherited: NodeJS.ProcessEnv = process.env) {
    this.inherited = inherited;
    this.serverName = serverName;
    this.config = config;
  }

  async connect(): Promise<McpToolInfo[]> {
    if (this.config.url) safeUrl(this.config.url);
    else this.start();
    await this.initialize();
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {}, START_TIMEOUT);
      if (!page || page.error) throw this.failure(page?.error?.message || 'did not list its tools');
      tools.push(...(page.result?.tools || []));
      cursor = page.result?.nextCursor;
    } while (cursor && tools.length < 1000);
    return tools;
  }

  /** `${NAME}` stands for a variable of the user's environment. */
  private fromEnv(value: string): string {
    return value.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] || '');
  }

  private failure(fallback: string): ProviderError {
    return new ProviderError(`MCP '${this.serverName}': ${this.lastError || fallback}`, 'mcp');
  }

  private async initialize(): Promise<void> {
    this.session = {};
    const init = await this.request('initialize', HANDSHAKE, START_TIMEOUT);
    if (!init || init.error) {
      const error = this.failure(init?.error?.message || 'did not respond to initialize');
      this.stop();
      throw error;
    }
    if (init.result?.protocolVersion) this.session['MCP-Protocol-Version'] = init.result.protocolVersion;
    await this.notify('notifications/initialized');
  }

  /** Log in with the browser. Connect again afterwards. */
  async login(show: (address: string) => void, signal?: AbortSignal): Promise<void> {
    if (!this.config.url) throw new Error('this server is a program on your computer and needs no login');
    await login(this.config.url, this.loginChallenge || '', { oauth: this.config.oauth, show, signal });
    this.loginChallenge = undefined;
  }

  private start(): void {
    const { command = '', args = [], env } = this.config;
    // On Windows `npx`, `uvx` etc. are .cmd shims that spawn() cannot run
    // without a shell; quote each part so paths with spaces survive.
    const options = {
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      env: { ...this.inherited, ...Object.fromEntries(Object.entries(env || {}).map(([name, value]) => [name, this.fromEnv(value)])) },
      windowsHide: true,
    };
    const quote = (part: string) => (/[\s"]/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part);
    const proc = process.platform === 'win32'
      ? spawn([command, ...args].map(quote).join(' '), { ...options, shell: true })
      : spawn(command, args, options);
    this.proc = proc;
    proc.on('error', (error) => {
      this.lastError = error.message;
      this.failAll();
    });
    proc.on('exit', () => this.failAll());
    proc.stdin.on('error', () => this.failAll());
    proc.stderr.resume(); // drain logs so the server never blocks on a full pipe
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.onData(chunk));
  }

  stop(): void {
    if (this.config.url && this.session['MCP-Session-Id']) {
      void this.post({ jsonrpc: '2.0' }, 1_000, 'DELETE').catch(() => undefined);
      this.session = {};
    }
    try {
      this.proc?.kill();
    } catch {
      /* ignore */
    }
    this.proc = undefined;
    this.failAll();
  }

  get connected(): boolean {
    return Boolean(this.proc);
  }

  /** Newline-delimited JSON-RPC: buffer partial lines across chunks. */
  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // non-JSON log line
      }
      if (typeof message?.id !== 'number') continue; // notification / server request
      const settle = this.pending.get(message.id);
      if (settle) {
        this.pending.delete(message.id);
        settle(message);
      }
    }
  }

  private failAll(): void {
    for (const settle of this.pending.values()) settle(null);
    this.pending.clear();
  }

  /**
   * Sends a request and resolves with the full JSON-RPC response envelope
   * ({ result } or { error }), or null on timeout / disconnect.
   */
  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<any | null> {
    if (this.config.url) return this.requestHttp(method, params, timeoutMs);
    const proc = this.proc;
    if (!proc) return null;
    const id = this.nextId++;
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      try {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  private async post(message: object, timeoutMs: number, method = 'POST'): Promise<Response> {
    const { session } = this; // stop() clears it while this is under way
    const custom = Object.entries(this.config.headers || {}).map(([name, value]) => [
      name, this.fromEnv(value),
    ]);
    const url = this.config.url!;
    const send = (token?: string): Promise<Response> => fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...Object.fromEntries(custom),
        ...session,
      },
      body: method === 'POST' ? JSON.stringify(message) : undefined,
      redirect: 'error', // a redirect would carry the headers to another address
      signal: AbortSignal.timeout(timeoutMs),
    });
    const token = await accessToken(url);
    const response = await send(token);
    if (response.status !== 401) return response;
    const renewed = token && (await accessToken(url, token));
    if (renewed) {
      await response.body?.cancel();
      return await send(renewed);
    }
    this.loginChallenge = response.headers.get('www-authenticate') || 'Bearer';
    return response;
  }

  private async requestHttp(method: string, params: Record<string, unknown>, timeoutMs: number, retried = false): Promise<any | null> {
    const id = this.nextId++;
    try {
      const response = await this.post({ jsonrpc: '2.0', id, method, params }, timeoutMs);
      if (response.status === 404 && this.session['MCP-Session-Id'] && !retried) {
        await response.body?.cancel();
        await this.initialize(); // the server dropped the session
        return await this.requestHttp(method, params, timeoutMs, true);
      }
      if (!response.ok || !response.body) {
        const detail = (await response.text()).replace(/\s+/g, ' ').slice(0, 200);
        return { error: { message: response.status === 401 ? `it needs a login: /mcp login ${this.serverName}` : `HTTP ${response.status} ${detail}`.trim() } };
      }
      const session = response.headers.get('mcp-session-id');
      if (method === 'initialize' && session) this.session['MCP-Session-Id'] = session;
      if (!response.headers.get('content-type')?.includes('text/event-stream')) return await response.json();
      for await (const payload of streamSse(response.body)) {
        const message = payload ? JSON.parse(payload) : undefined;
        if (message?.id === id && !message.method) return message;
      }
      return { error: { message: 'the connection closed without an answer' } };
    } catch (error) {
      const { message, cause } = error as Error & { cause?: Error };
      return { error: { message: cause?.message || message } };
    }
  }

  private async notify(method: string): Promise<void> {
    const message = { jsonrpc: '2.0', method, params: {} };
    try {
      if (this.config.url) await (await this.post(message, 10_000)).body?.cancel();
      else this.proc?.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* the next request reports what is wrong */
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const response = await this.request('tools/call', { name, arguments: args }, CALL_TIMEOUT);
    if (!response) return { ok: false, output: `MCP '${this.serverName}' disconnected or timed out` };
    if (response.error) return { ok: false, output: response.error.message || 'MCP error' };
    const content = response.result?.content || [];
    const text = content
      .filter((part: any) => part.type === 'text')
      .map((part: any) => part.text)
      .join('\n');
    const isError = Boolean(response.result?.isError);
    const others = content.filter((part: any) => part.type !== 'text').map((part: any) => part.type);
    const output = [text, others.length ? `[not shown: ${others.join(', ')}]` : ''].filter(Boolean).join('\n');
    return { ok: !isError, output: output || '(empty result)' };
  }
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: { type: 'object'; $defs?: unknown; properties?: Record<string, unknown>; required?: string[] };
}

export function mcpToolDefs(
  server: McpServer,
  infos: McpToolInfo[],
): ToolDef[] {
  return infos.map((info) => {
    // the model APIs accept only these characters, and 64 of them
    const qualified = `mcp__${server.serverName}__${info.name}`.replace(/[^\w-]/g, '_').slice(0, 64);
    const tool: ToolDef = {
      name: qualified,
      description: `${info.description || 'MCP tool'} (from server: ${server.serverName})`,
      permission: 'mcp',
      parameters: {
        type: 'object',
        ...(info.inputSchema?.$defs ? { $defs: info.inputSchema.$defs } : {}), // properties refer to them
        properties: info.inputSchema?.properties || {},
        required: info.inputSchema?.required || [],
      },
      async run(args, ctx: ToolContext) {
        return await server.callTool(info.name, args);
      },
      renderCall(args) {
        return `${qualified}(${JSON.stringify(args).slice(0, 80)})`;
      },
      renderResult(outcome) {
        const flat = outcome.output.split('\n')[0].slice(0, 150);
        return { ok: outcome.ok, text: flat };
      },
    };
    return tool;
  });
}
