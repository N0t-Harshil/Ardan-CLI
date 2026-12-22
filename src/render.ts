// Zero-dependency ANSI renderer.
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import type { RenderEvent } from './agent.ts';
import type { PermissionAnswer } from './types.ts';
import { MarkdownStream, isLive, selectOption, setActivity, shareKeyboard, withKeyboard } from './ui.ts';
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

// Ardan's theme: sky blue, Krishna blue and charcoal, in the 256 colours every terminal has
const THEMES = {
  dark: { sky: '38;5;117', krishna: '38;5;33', back: '48;5;236', red: '91', green: '92', yellow: '93', logo: [117, 117, 75, 75, 33, 33] },
  // the same blues, dark enough to read on white
  light: { sky: '38;5;25', krishna: '38;5;26', back: '48;5;254', red: '38;5;160', green: '38;5;28', yellow: '38;5;130', logo: [39, 39, 33, 33, 26, 26] },
};
let theme = THEMES.dark;
export const setTheme = (name: 'dark' | 'light' = 'dark'): void => void (theme = THEMES[name]);
export const red = (text: string) => color(theme.red, text);
export const green = (text: string) => color(theme.green, text);
export const yellow = (text: string) => color(theme.yellow, text);
export const accent = (text: string) => color(theme.sky, text);
export const cyan = (text: string) => color(theme.krishna, text);
export const line = (text: string) => color('38;5;240', text);
/** Sky blue on charcoal: the chosen row and your own messages. */
export const highlight = (text: string) => (ENABLE_COLOR ? `\x1b[${theme.back}m${accent(text)}\x1b[49m` : text);

/** Menus, the input box and formatted answers need a real terminal on both ends. */
export const fullTerminal = (): boolean =>
  Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.env.TERM !== 'dumb';

const paintDiff = (line: string): string => {
  const mark = /^(?: *\d+ )?([+-]) /.exec(line)?.[1];
  return mark === '+' ? green(line) : mark === '-' ? red(line) : dim(line);
};

export function clearLine(): void {
  if (process.stdout.isTTY && !isLive()) process.stdout.write('\r\x1b[2K');
}

const LOGO = [
  ' █████╗ ██████╗ ██████╗  █████╗ ███╗   ██╗',
  '██╔══██╗██╔══██╗██╔══██╗██╔══██╗████╗  ██║',
  '███████║██████╔╝██║  ██║███████║██╔██╗ ██║',
  '██╔══██║██╔══██╗██║  ██║██╔══██║██║╚██╗██║',
  '██║  ██║██║  ██║██████╔╝██║  ██║██║ ╚████║',
  '╚═╝  ╚═╝╚═╝  ╚═╝╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═══╝',
];

export interface StartInfo {
  version: string;
  provider: string;
  model: string;
  folder: string;
  /** What stops the first prompt from working, if anything. */
  problem?: string;
}

/** Logo with the session next to it in a terminal, one line everywhere else. */
export function printBanner(info: StartInfo, full: boolean): void {
  const columns = process.stdout.columns || 80;
  if (!full || columns < 50) {
    console.log(`${bold(accent('ardan'))} ${dim(`${info.version} · ${info.provider} · ${info.model}`)}`);
    if (info.problem) console.log(yellow(`⚑ ${info.problem}`));
    return;
  }
  const beside = columns >= 90;
  const room = columns - (beside ? 60 : 13);
  const home = os.homedir();
  const folder = info.folder.startsWith(home) ? `~${info.folder.slice(home.length)}` : info.folder;
  const fit = (text: string) => (text.length > room ? `…${text.slice(1 - room)}` : text);
  const details = [
    `${bold('Ardan')} ${dim(`${info.version} · the coding agent for any model`)}`,
    '',
    `${dim('model ')}  ${accent(fit(info.model))} ${dim(info.provider)}`,
    `${dim('folder')}  ${fit(folder)}`,
    info.problem ? yellow(`⚑ ${info.problem}`) : dim('/ commands · @ files · ! shell · ? help'),
  ];
  console.log();
  LOGO.forEach((row, index) => console.log(`  ${color(`38;5;${theme.logo[index]}`, row)}${beside && details[index] ? `   ${details[index]}` : ''}`));
  if (!beside) for (const detail of details) console.log(detail ? `  ${detail}` : '');
}

/** Paths inside the project read better without the long prefix. */
export function shortPaths(text: string): string {
  const root = process.cwd();
  for (const prefix of [root, root.replace(/\\/g, '/')]) {
    text = text.replaceAll(prefix + path.sep, '').replaceAll(`${prefix}/`, '').replaceAll(prefix, '.');
  }
  return text;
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
    if (!this.showSpinner || setActivity(label)) return;
    this.waitingLabel = label;
    if (this.spinner) return;
    const frames = ['·', '✢', '✶', '✻', '✶', '✢'];
    this.spinner = setInterval(() => {
      const icon = frames[this.frame++ % frames.length];
      process.stdout.clearLine?.(0);
      process.stdout.cursorTo?.(0);
      const seconds = Math.floor((Date.now() - this.turnStarted) / 1000);
      process.stdout.write(`${accent(`${icon} ${this.waitingLabel}…`)} ${dim(`(${seconds}s · ctrl+c to interrupt)`)}`);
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
        setActivity('Writing');
        this.displayText(event.text || '');
        break;
      }
      case 'tool_call': {
        this.stopSpinner();
        this.flushPending();
        this.ensureFreshLine();
        const [, name, rest] = /^([\w-]*)([\s\S]*)$/.exec(shortPaths(event.call || event.tool || '').replace(/^TodoWrite/, 'Checklist'))!;
        const space = (process.stdout.columns || Infinity) - name.length - 5;
        this.print(`${accent('●')} ${bold(name)}${rest.length > space ? `${rest.slice(0, space - 2)}…)` : rest}`);
        this.startSpinner(event.tool === 'TodoWrite' ? 'Planning' : `Running ${event.tool}`);
        break;
      }
      case 'tool_result': {
        this.stopSpinner();
        this.ensureFreshLine();
        if (isLive() && event.tool === 'TodoWrite' && event.ok) {
          this.print(''); // the list itself stays in view below
          this.startSpinner('Thinking');
          break;
        }
        const room = (process.stdout.columns || Infinity) - 9;
        const lines = shortPaths(stripVTControlCharacters(event.result || (event.ok ? 'done' : 'failed')))
          .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trimEnd().split('\n')
          .map((text) => (text.length > room ? `${text.slice(0, room - 1)}…` : text));
        lines.forEach((text, index) => {
          const shown = `${event.ok ? '' : index ? '  ' : '✖ '}${text}`;
          this.print(event.ok ? `  ${index ? ' ' : '⎿'}  ${dim(shown)}` : red(`  ${index ? ' ' : '⎿'}  ${shown}`));
        });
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
  /** Offer to remember this exact command. */
  rule = false,
): Promise<PermissionAnswer> {
  clearLine();
  if (fullTerminal()) {
    const inner = shortPaths(call).replace(/^[\w-]+\((.*)\)( \[bg\])?$/s, '$1$2');
    const isDiff = tool === 'Edit' || tool === 'Write';
    console.log(`${yellow('╭─')} ${bold(tool)}${isDiff ? ` ${accent(inner)}` : ''}`);
    for (const line of isDiff ? preview.map(paintDiff) : preview.length ? preview : [inner]) console.log(`${yellow('│')}  ${line}`);
    console.log(yellow('╰─'));
    const answers: Array<[string, string, PermissionAnswer]> = [
      ['Yes', 'y', 'allow'],
      [`Yes, and allow all ${SCOPES[category] || category.replace('mcp:', 'tools of ')} this session`, 'a', 'always'],
      ...(rule ? [[`Yes, and never ask again for exactly this command`, 'e', 'rule'] as [string, string, PermissionAnswer]] : []),
      ['No', 'n', 'deny'],
      ['No, and say what to do instead', 't', 'tell'],
    ];
    const choice = await selectOption(answers.map(([label]) => label), { shortcuts: answers.map(([, letter]) => letter).join(''), title: 'Allow this?' });
    return choice === null ? 'deny' : answers[choice][2];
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
