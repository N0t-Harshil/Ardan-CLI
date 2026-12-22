// Zero-dependency ANSI renderer.
import path from 'node:path';
import readline from 'node:readline';
import type { RenderEvent } from './agent.ts';
import type { PermissionAnswer } from './types.ts';
import { MarkdownStream, selectOption, shareKeyboard, turnHint, withKeyboard } from './ui.ts';
import { parseSingleCall } from './utils/tooljson.ts';

const ENABLE_COLOR =
  process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0';

const BK = String.fromCharCode(96);
const TRI = `${BK}${BK}${BK}`; // the marker a model uses to open/close a fenced block

/** Bold/dim (1, 2) are closed by 22, foreground colors by 39. */
export const color = (code: string, text: string) =>
  ENABLE_COLOR ? `\x1b[${code}m${text}\x1b[${code.length === 1 ? 22 : 39}m` : text;

export const dim = (text: string) => color('2', text);
export const bold = (text: string) => color('1', text);
export const red = (text: string) => color('91', text);
export const green = (text: string) => color('92', text);
export const yellow = (text: string) => color('93', text);

// Ardan's theme: sky blue, Krishna blue and charcoal, in the 256 colours every terminal has
const SKY = '38;5;117';
const KRISHNA = '38;5;33';
export const accent = (text: string) => color(SKY, text);
export const cyan = (text: string) => color(KRISHNA, text);
export const line = (text: string) => color('38;5;240', text);
/** Sky blue on charcoal: the chosen row and your own messages. */
export const highlight = (text: string) => (ENABLE_COLOR ? `\x1b[48;5;236m${accent(text)}\x1b[49m` : text);

/** Menus, the input box and formatted answers need a real terminal on both ends. */
export const fullTerminal = (): boolean =>
  Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.env.TERM !== 'dumb';

const paintDiff = (line: string): string => {
  const mark = /^(?: *\d+ )?([+-]) /.exec(line)?.[1];
  return mark === '+' ? green(line) : mark === '-' ? red(line) : dim(line);
};

export function clearLine(): void {
  if (process.stdout.isTTY) process.stdout.write('\r\x1b[2K');
}

const LOGO = [
  ' █████╗ ██████╗ ██████╗  █████╗ ███╗   ██╗',
  '██╔══██╗██╔══██╗██╔══██╗██╔══██╗████╗  ██║',
  '███████║██████╔╝██║  ██║███████║██╔██╗ ██║',
  '██╔══██║██╔══██╗██║  ██║██╔══██║██║╚██╗██║',
  '██║  ██║██║  ██║██████╔╝██║  ██║██║ ╚████║',
  '╚═╝  ╚═╝╚═╝  ╚═╝╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═══╝',
];
const LOGO_COLORS = [117, 117, 75, 75, 33, 33];

export interface StartInfo {
  version: string;
  provider: string;
  model: string;
  folder: string;
  /** What stops the first prompt from working, if anything. */
  problem?: string;
}

/** Logo and session card in a terminal, one line everywhere else. */
export function printBanner(info: StartInfo, full: boolean): void {
  const columns = process.stdout.columns || 80;
  if (!full || columns < 50) {
    console.log(`${bold(accent('ardan'))} ${dim(`${info.version} · ${info.provider} · ${info.model}`)}`);
    if (info.problem) console.log(yellow(`⚑ ${info.problem}`));
    return;
  }
  const inner = Math.min(64, columns - 4);
  const center = (text: string, size: number) => ' '.repeat(Math.max(0, Math.floor((columns - size) / 2))) + text;
  const fit = (text: string) => (text.length > inner - 13 ? `…${text.slice(14 - inner)}` : text);
  const row = (label: string, value: string) =>
    center(`${line('│')}  ${dim(label.padEnd(10))}${fit(value)}${' '.repeat(Math.max(0, inner - 12 - fit(value).length))}${line('│')}`, inner + 2);
  console.log();
  LOGO.forEach((line, index) => console.log(center(color(`38;5;${LOGO_COLORS[index]}`, line), 42)));
  const tagline = 'the open coding agent for any model';
  console.log(`\n${center(dim(tagline), tagline.length)}\n`);
  console.log(center(line(`╭${'─'.repeat(inner)}╮`), inner + 2));
  console.log(row('provider', info.provider));
  console.log(row('model', info.model));
  console.log(row('folder', info.folder));
  console.log(center(line(`╰${'─'.repeat(inner)}╯`), inner + 2));
  const status = info.problem ? `⚑ ${info.problem}` : `● ready · v${info.version}`;
  console.log(center(info.problem ? yellow(status) : green(status), status.length));
}

export interface Renderer {
  startTurn(): void;
  event(event: RenderEvent): void;
  finishTurn(): void;
}

export class LiveRenderer implements Renderer {
  private spinner?: NodeJS.Timeout;
  private frame = 0;
  private waitingLabel = '';
  private showSpinner: boolean;
  private lastOutputWasText = false;
  private readonly print: (line: string) => void;
  private readonly write: (text: string) => void;
  private readonly writeRaw: (text: string) => void;
  private toolNames = new Set<string>();
  private suppress: { buffer: string } | null = null;
  private wb = ''; // streamed-char window (line assembler)
  private midLine = false; // part of the current line is already on screen
  private inThinking = false;
  private turnStarted = Date.now();
  private readonly markdown?: MarkdownStream;

  constructor(
    print: (line: string) => void = (line) => console.log(line),
    write: (text: string) => void = (text) => process.stdout.write(text),
  ) {
    this.print = print;
    this.markdown = process.stdout.isTTY && process.env.TERM !== 'dumb' ? new MarkdownStream() : undefined;
    this.write = (text) => write(this.markdown ? this.markdown.push(text) : text);
    this.writeRaw = write;
    this.showSpinner = Boolean(process.stdout.isTTY) && process.env.ARDAN_NO_SPINNER !== '1';
  }

  /** Tool names recognized for text-JSON tool-call suppression. */
  setSuppressedNames(names: string[]): void {
    this.toolNames = new Set(names);
  }

  startTurn(): void {
    this.turnStarted = Date.now();
    this.lastOutputWasText = false;
  }

  /* -------------------------------------------- streamed text filter */

  private displayText(text: string): void {
    this.wb += text;
    this.drain();
  }

  private drain(): void {
    for (;;) {
      const newlineAt = this.wb.indexOf('\n');
      if (newlineAt === -1) break;
      const line = this.wb.slice(0, newlineAt);
      this.wb = this.wb.slice(newlineAt + 1);
      if (this.midLine) {
        this.midLine = false;
        this.emit(`${line}\n`);
        continue;
      }
      if (this.suppress) {
        if (this.isCloseLine(line)) {
          this.closeSuppress(line);
        } else {
          this.suppress.buffer += `${line}\n`;
        }
        continue;
      }
      if (this.opensSuppress(line)) {
        this.suppress = { buffer: `${line}\n` };
      } else if (!this.isBareCall(line)) {
        this.emit(`${line}\n`);
      }
    }
    // Show a partial line right away unless it may still become a tool call.
    if (this.wb && !this.suppress && (this.midLine || !this.mayHideLine(this.wb))) {
      this.emit(this.wb);
      this.wb = '';
      this.midLine = true;
    }
  }

  private emit(text: string): void {
    this.stopSpinner();
    this.write(text);
  }

  private mayHideLine(partial: string): boolean {
    const start = partial.trimStart();
    return TRI.startsWith(start) || start.startsWith(TRI) || start.startsWith('{');
  }

  /** A whole line that is just {"name": "<tool>", ...}, as small models write it. */
  private isBareCall(line: string): boolean {
    const trimmed = line.trim();
    return trimmed.startsWith('{') && Boolean(parseSingleCall(trimmed, this.toolNames));
  }

  private opensSuppress(line: string): boolean {
    const trimmed = line.trimStart();
    return (
      trimmed === `${TRI}json` ||
      trimmed.startsWith(`${TRI}json`) ||
      trimmed.startsWith(`${TRI}tool`) ||
      trimmed.startsWith(`${TRI}{`)
    );
  }

  private isCloseLine(line: string): boolean {
    const trimmed = line.trim();
    return trimmed === TRI || trimmed === `${TRI}/tool${TRI}`;
  }

  private closeSuppress(closeLine: string): void {
    const region = this.suppress;
    if (!region) return;
    this.suppress = null;
    // The buffer holds the opening fence line plus body lines; the close
    // line itself was not appended (we detected it in place).
    const inner = region.buffer.slice(region.buffer.indexOf('\n') + 1);
    const call = parseSingleCall(inner.trim(), this.toolNames);
    if (!call) {
      // Ordinary fenced code (a json example, a real snippet) — show it.
      this.write(`${region.buffer}${closeLine}\n`);
    }
    // Tool call: hidden; the loop emits its own tool trace line.
  }

  finishTurn(): void {
    this.stopSpinner();
    this.flushPending();
    this.endAnswer();
    this.lastOutputWasText = false;
  }

  private flushPending(): void {
    const insideFence = Boolean(this.suppress);
    if (this.suppress) {
      // Turn ended while a fenced block was open — flush it verbatim.
      this.write(this.suppress.buffer);
      this.suppress = null;
      this.lastOutputWasText = true;
    }
    if (this.wb) {
      if (insideFence || !this.isBareCall(this.wb)) {
        this.write(this.wb);
        this.lastOutputWasText = true;
      }
      this.wb = '';
    }
    this.midLine = false;
  }

  /* -------------------------------------------------------- spinner */

  private startSpinner(label: string): void {
    if (!this.showSpinner) return;
    this.waitingLabel = label;
    if (this.spinner) return;
    const frames = ['·', '✢', '✶', '✻', '✶', '✢'];
    this.spinner = setInterval(() => {
      const icon = frames[this.frame++ % frames.length];
      process.stdout.clearLine?.(0);
      process.stdout.cursorTo?.(0);
      const seconds = Math.floor((Date.now() - this.turnStarted) / 1000);
      process.stdout.write(`${accent(`${icon} ${this.waitingLabel}…`)} ${dim(turnHint(`${seconds}s`, this.waitingLabel.length + 4))}`);
    }, 180);
  }

  /** Also called before anything prompts: the spinner redraws its line and would erase the question. */
  stopSpinner(): void {
    if (this.spinner) {
      clearInterval(this.spinner);
      this.spinner = undefined;
      process.stdout.clearLine?.(0);
      process.stdout.cursorTo?.(0);
    }
  }

  /** The input box and tool lines bring their own blank line in a terminal. */
  private endAnswer(): void {
    if (!this.markdown) return this.ensureFreshLine();
    this.writeRaw(this.markdown.end());
  }

  private ensureFreshLine(): void {
    if (this.lastOutputWasText) {
      const rest = this.markdown?.end();
      if (rest) this.writeRaw(rest);
      this.print('');
      this.lastOutputWasText = false;
    }
  }

  /* ---------------------------------------------------------- events */

  event(event: RenderEvent): void {
    if (this.inThinking && event.type !== 'thinking') {
      this.inThinking = false;
      this.print('');
    }
    switch (event.type) {
      case 'thinking': {
        if (!event.text) break;
        this.stopSpinner();
        if (!this.inThinking) this.writeRaw(dim('✻ '));
        this.inThinking = true;
        this.writeRaw(dim(event.text));
        break;
      }
      case 'notice': {
        this.stopSpinner();
        this.print(yellow(`  ⚑ ${event.text}`));
        break;
      }
      case 'turn_start': {
        this.stopSpinner();
        this.ensureFreshLine();
        this.startSpinner('Thinking');
        break;
      }
      case 'activity': {
        this.startSpinner(event.text || 'Working');
        break;
      }
      case 'text': {
        this.lastOutputWasText = true;
        this.displayText(event.text || '');
        break;
      }
      case 'tool_call': {
        this.stopSpinner();
        this.flushPending();
        this.ensureFreshLine();
        const [, name, rest] = /^([\w-]*)([\s\S]*)$/.exec(event.call || event.tool || '')!;
        this.print(`${accent('●')} ${bold(name)}${rest}`);
        this.startSpinner(`Running ${event.tool}`);
        break;
      }
      case 'tool_result': {
        this.stopSpinner();
        this.ensureFreshLine();
        // paths inside the project read better without the long prefix
        let result = (event.result || (event.ok ? 'done' : 'failed')).replaceAll(process.cwd() + path.sep, '');
        const room = (process.stdout.columns || Infinity) - 9;
        if (!result.includes('\n') && result.length > room) result = `${result.slice(0, room - 1)}…`;
        this.print(event.ok ? `  ⎿  ${dim(result)}` : red(`  ⎿  ✖ ${result}`));
        for (const line of event.diff || []) this.print(`     ${paintDiff(line)}`);
        if (process.stdout.isTTY) this.print('');
        this.startSpinner('Thinking');
        break;
      }
      case 'status': {
        this.stopSpinner();
        this.flushPending();
        this.endAnswer();
        break;
      }
      case 'turn_end': {
        this.stopSpinner();
        this.flushPending();
        this.endAnswer();
        break;
      }
      case 'error': {
        this.stopSpinner();
        this.flushPending();
        this.ensureFreshLine();
        this.print(red(`  ✖ ${event.text}`));
        break;
      }
    }
  }
}

/* -------------------------------------------------- permission prompt */

const SCOPES: Record<string, string> = { write: 'file changes', bash: 'commands', web: 'web access' };

export async function askPermission(
  tool: string,
  call: string,
  preview: string[] = [],
  category = tool,
): Promise<PermissionAnswer> {
  clearLine();
  if (fullTerminal()) {
    console.log(`\n${yellow('╭─')} ${bold(tool)}`);
    if (tool === 'Edit' || tool === 'Write') preview = preview.map(paintDiff);
    for (const line of preview.length ? preview : [call]) console.log(`${yellow('│')} ${line}`);
    console.log(`${yellow('╰─')} Allow this?`);
    const choice = await selectOption(
      ['Yes', `Yes, and allow all ${SCOPES[category] || category.replace('mcp:', 'tools of ')} this session`, 'No'],
      { shortcuts: 'yan' },
    );
    return choice === 0 ? 'allow' : choice === 1 ? 'always' : 'deny';
  }
  console.log(yellow(`  ? ${bold(tool)} ${dim(call)}`));
  for (const line of preview) {
    console.log(`      ${tool === 'Edit' || tool === 'Write' ? paintDiff(line) : line}`);
  }
  const answer = (await readUserLine(yellow('    allow? [y] once  [a] this session  [n] no '))).trim().toLowerCase();
  if (answer === 'a' || answer === 'always') return 'always';
  return answer === 'y' || answer === 'yes' ? 'allow' : 'deny';
}

/** One-shot prompt on a fresh readline interface. Ctrl+C / Ctrl+D answer with ''. */
export const readUserLine = (prompt: string): Promise<string> => withKeyboard(() => questionLine(prompt));

async function questionLine(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  if (fullTerminal()) shareKeyboard(rl);
  return await new Promise<string>((resolve) => {
    rl.on('close', () => resolve(''));
    rl.on('SIGINT', () => {
      rl.close();
      // readline holds the terminal in raw mode, so pass Ctrl+C on to the running turn
      process.emit('SIGINT');
    });
    rl.question(prompt, (answer) => {
      resolve(answer); // before close(), whose handler resolves with ''
      rl.close();
    });
  });
}
