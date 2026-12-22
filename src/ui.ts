// Interactive terminal pieces: the input box with its live menu and status
// line, the pick-list, and markdown formatting for streamed answers.
import readline from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { clipboardImage, imageType } from './images.ts';
import { accent, bold, cyan, dim, fullTerminal, highlight, line as lineColor } from './render.ts';

const out = process.stdout;
const width = (): number => Math.max(20, out.columns || 80);
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text);
const rule = (): string => lineColor('─'.repeat(width() - 1));

function statusRow([left, right]: [string, string]): string {
  const room = width() - 5 - left.length;
  const shown = room > 10 ? clip(right, room) : '';
  return `  ${accent(clip(left, width() - 4))}${' '.repeat(Math.max(1, width() - 3 - left.length - shown.length))}${dim(shown)}`;
}

/* ----------------------------------------------------------- keyboard */

let releaseTimer: NodeJS.Timeout | undefined;

/**
 * The input box, a running turn and its questions pass the keyboard on within
 * milliseconds. Windows loses keys when raw mode is switched off and on again
 * that fast, so it is only switched off once nobody has claimed it for a while.
 */
function claimKeyboard(): void {
  clearTimeout(releaseTimer);
  readline.emitKeypressEvents(process.stdin);
  if (!process.stdin.isRaw) process.stdin.setRawMode?.(true);
  process.stdin.resume();
}

function releaseKeyboard(): void {
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(() => {
    process.stdin.setRawMode?.(false);
    process.stdin.pause();
  }, 100);
}

/** Keep a readline interface from switching the terminal mode itself when it closes. */
export function shareKeyboard(rl: readline.Interface): void {
  clearTimeout(releaseTimer);
  Object.assign(rl, { pause: () => rl, _setRawMode: () => undefined });
  rl.on('close', releaseKeyboard);
}

/* ---------------------------------------------------------- input box */

export interface Suggestion {
  /** Replaces the word being typed. */
  value: string;
  hint?: string;
}

export interface PromptOptions {
  history: string[];
  /** Menu entries for the text before the cursor. */
  suggest: (line: string) => Suggestion[];
  /** Status line: left and right part, uncoloured. */
  status: () => [string, string];
  onShiftTab: () => void;
}

/** What readline offers beyond its typings; `_ttyWrite` handles one key press. */
type Editor = readline.Interface & {
  line: string;
  cursor: number;
  prevRows: number;
  _ttyWrite: (text: string | undefined, key: readline.Key) => void;
};

// the line editor works on one line; line breaks are shown as this sign until sent
export const NEWLINE = '⏎ ';
const NEWLINE_MARK = /⏎ ?/g;
const SHORTCUTS = [
  ['/  commands', '@  attach a file or image', '!  run a shell command'],
  ['shift+tab  change mode', 'alt+v  paste a screenshot', '\\ then enter  new line'],
  ['esc  clear / interrupt', '↑ or ctrl+r  earlier messages', 'ctrl+c twice  exit'],
  ['type while it works: enter queues your next message'],
];

const MENU_ROWS = 7;
const pastes = new Map<string, string>(); // placeholder -> text; kept so recalled history still works
let box: { hide: () => void; show: () => void } | undefined;

/** Run something that prints while the input box may be on screen. */
export async function aroundPrompt<T>(work: () => T | Promise<T>): Promise<T> {
  const current = box;
  current?.hide();
  try {
    return await work();
  } finally {
    if (current && current === box) current.show();
  }
}

/** Resolves to the submitted line, or null to exit. Needs a terminal. */
export function promptBox(options: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    let menu: Suggestion[] = [];
    let selected = 0;
    let menuClosed = false;
    let exitHintUntil = 0;
    let hidden = false;
    let picking = false;
    let done = false;
    let pasting: string | undefined;

    out.write(`\n${rule()}\n\x1b[?2004h`); // bracketed paste on
    const rl = readline.createInterface({
      input: process.stdin,
      output: out,
      prompt: accent('❯ '),
      history: options.history,
      historySize: 200,
    }) as Editor;
    shareKeyboard(rl);
    rl.on('history', (entries) => options.history.splice(0, Infinity, ...entries));
    const edit = rl._ttyWrite.bind(rl);

    const endRow = (): number => {
      const cursor = rl.cursor;
      rl.cursor = rl.line.length;
      const { rows } = rl.getCursorPos();
      rl.cursor = cursor;
      return rows;
    };

    let note = '';
    /** Shown as a short label; the prompt gets an @"path" mention. */
    const attachImage = (file: string): void => {
      const label = `[image #${pastes.size + 1}]`;
      pastes.set(label, `@"${file}"`);
      edit(`${label} `, {});
    };

    const statusLine = (): string => {
      if (note) return `  ${dim(note)}`;
      if (Date.now() < exitHintUntil) return `  ${dim('press Ctrl+C again to exit')}`;
      return statusRow(options.status());
    };

    const menuLines = (): string[] => {
      const first = Math.max(0, Math.min(selected - MENU_ROWS + 1, menu.length - MENU_ROWS));
      const shown = menu.slice(first, first + MENU_ROWS);
      const column = Math.min(32, Math.max(...shown.map((item) => item.value.length)) + 2);
      return shown.map((item, index) => {
        const active = first + index === selected;
        const name = clip(item.value, width() - 6).padEnd(column);
        const hint = clip((item.hint || '').replace(/\s+/g, ' '), Math.max(0, width() - 6 - name.length));
        return active ? `  ${highlight(`${name} ${hint}`)}` : `  ${dim(`${name} ${hint}`)}`;
      });
    };

    /** Everything below the typed text; the cursor ends where it started. */
    const draw = (): void => {
      if (done || hidden) return;
      const at = rl.getCursorPos();
      const down = endRow() - at.rows;
      const column = Math.floor((width() - 4) / 3);
      const help = rl.line === '?' ? SHORTCUTS.map((row) => `  ${dim(clip(row.map((item) => item.padEnd(column)).join('').trimEnd(), width() - 3))}`) : [];
      const below = [rule(), ...help, ...(menu.length ? menuLines() : []), statusLine()];
      out.write(
        `\x1b[?25l${down > 0 ? `\x1b[${down}B` : ''}${below.map((line) => `\r\n\x1b[2K${line}`).join('')}\x1b[J` +
          `\x1b[${down + below.length}A\x1b[${at.cols + 1}G\x1b[?25h`,
      );
    };

    /** Remove the box, from the blank line above it down. */
    const erase = (rowsAbove: number): void => void out.write(`\x1b[${rowsAbove}A\r\x1b[J`);

    const refreshMenu = (): void => {
      const before = rl.line.slice(0, rl.cursor);
      menu = menuClosed || rl.cursor !== rl.line.length ? [] : options.suggest(before);
      selected = 0;
    };

    const lastWord = (): string => /\S*$/.exec(rl.line)![0];
    const accept = (): void => {
      const { value } = menu[selected];
      for (let left = lastWord().length; left > 0; left--) edit(undefined, { name: 'backspace' });
      edit(value.endsWith('/') ? value : `${value} `, {});
      refreshMenu();
    };

    const finish = (value: string | null): void => {
      if (done) return;
      done = true;
      box = undefined;
      out.removeListener('resize', onResize);
      out.write('\x1b[?2004l');
      resolve(value);
    };

    rl._ttyWrite = (text, key = {}) => {
      if (done) return;
      if (picking) return; // the list of earlier messages has the keyboard
      if (hidden) {
        // a scheduled task is using the screen; its own prompts read the keys
        if (key.name === 'escape' || (key.ctrl && key.name === 'c')) process.emit('SIGINT');
        return;
      }
      if (key.name === 'paste-start') {
        pasting = '';
        return;
      }
      if (key.name === 'paste-end' && pasting !== undefined) {
        const pasted = pasting.replace(/\r\n?/g, '\n').replace(/\n$/, '');
        pasting = undefined;
        if (pasted.includes('\n')) {
          const label = `[pasted text #${pastes.size + 1}, ${pasted.split('\n').length} lines]`;
          pastes.set(label, pasted);
          edit(label, {});
        } else if (pasted) {
          // dropping a file on a terminal pastes its path
          const file = pasted.trim().replace(/^(["'])(.*)\1$/, '$2');
          if (/[\\/]/.test(file) && imageType(file)) attachImage(file);
          else edit(pasted, {});
        }
        refreshMenu();
        draw();
        return;
      }
      if (pasting !== undefined) {
        pasting += text || '';
        return;
      }

      note = '';
      if (key.name === 'v' && (key.meta || key.ctrl)) {
        note = 'reading the clipboard…';
        draw();
        void clipboardImage().then((file) => {
          if (done) return;
          note = file ? '' : 'no image on the clipboard';
          if (file) attachImage(file);
          draw();
        });
        return;
      }
      if (key.ctrl && key.name === 'r') {
        const earlier = [...new Set(options.history)];
        if (!earlier.length) return;
        box?.hide();
        picking = true;
        void selectOption(earlier, { title: 'Earlier messages', filter: true }).then((choice) => {
          picking = false;
          box?.show();
          if (choice === null) return;
          edit(undefined, { name: 'e', ctrl: true });
          edit(undefined, { name: 'u', ctrl: true });
          edit(earlier[choice], {});
          draw();
        });
        return;
      }
      const isEnter = key.name === 'return' || key.name === 'enter';
      if (menu.length && (key.name === 'up' || key.name === 'down')) {
        selected = (selected + (key.name === 'up' ? menu.length - 1 : 1)) % menu.length;
        return draw();
      }
      if (key.name === 'tab') {
        if (key.shift) options.onShiftTab();
        else if (menu.length) accept();
        return draw();
      }
      if (key.name === 'escape') {
        if (menu.length) menuClosed = true;
        else edit(undefined, { name: 'u', ctrl: true });
        menu = [];
        return draw();
      }
      if (key.ctrl && key.name === 'c') {
        if (rl.line) {
          edit(undefined, { name: 'e', ctrl: true });
          edit(undefined, { name: 'u', ctrl: true });
        } else if (Date.now() < exitHintUntil) {
          erase(2);
          finish(null);
          rl.close();
          return;
        } else {
          exitHintUntil = Date.now() + 1500;
          setTimeout(draw, 1550).unref();
        }
        menu = [];
        return draw();
      }
      if (isEnter && (key.name === 'enter' || key.meta || (rl.line.endsWith('\\') && rl.cursor === rl.line.length))) {
        if (rl.line.endsWith('\\')) edit(undefined, { name: 'backspace' });
        edit(NEWLINE, {});
        return draw();
      }
      if (isEnter) {
        if (menu.length && menu[selected].value !== lastWord()) {
          accept();
          // a file still belongs in a sentence; a command is ready to run
          if (!rl.line.startsWith('/')) return draw();
        }
        edit(undefined, { name: 'e', ctrl: true });
        const line = rl.line.trimEnd();
        erase(endRow() + 2);
        if (line) echoPrompt(line);
        let value = line.replaceAll(NEWLINE_MARK, '\n');
        for (const [label, pasted] of pastes) value = value.replaceAll(label, () => pasted);
        if (line && options.history[0] !== line) options.history.unshift(line);
        finish(value);
        rl.close();
        return;
      }
      if (key.ctrl && key.name === 'd' && !rl.line) erase(2);

      const before = rl.line;
      edit(text, key);
      if (rl.line !== before) menuClosed = false;
      refreshMenu();
      draw();
    };

    const onResize = (): void => void setImmediate(draw); // after readline's own redraw
    out.on('resize', onResize);
    rl.on('close', () => finish(null));

    box = {
      hide: () => {
        if (hidden || done) return;
        erase(rl.getCursorPos().rows + 2);
        hidden = true;
      },
      show: () => {
        if (!hidden || done) return;
        hidden = false;
        claimKeyboard(); // a question asked meanwhile may have released it
        out.write(`\n${rule()}\n`);
        rl.prevRows = 0;
        rl.prompt(true);
        draw();
      },
    };
    rl.prompt();
    if (typed.draft) edit(typed.draft, {}); // started while the last turn ran
    typed.draft = '';
    draw();
  });
}

/* ------------------------------------------------ typing while it works */
const typed = { draft: '', queued: [] as string[] };
let turnKeys: { listen: () => void; ignore: () => void } | undefined;

export interface LiveOptions {
  status: () => [string, string];
  /** Lines under the spinner: the checklist, running sub-agents. */
  details: () => string[];
  onShiftTab: () => void;
}

/**
 * While Ardan works, the bottom of the screen keeps what it is doing and an
 * input box. Everything printed meanwhile goes above it: each write erases the
 * area, prints, and draws it again, in one go so that nothing flickers.
 */
let live: { activity: string; pause: () => void; resume: () => void; draw: () => void } | undefined;

/** Text for the spinner; false when there is no live area to show it. */
export function setActivity(text: string): boolean {
  if (live) live.activity = text;
  return Boolean(live);
}
export const isLive = (): boolean => Boolean(live);

const FRAMES = ['·', '✢', '✶', '✻', '✶', '✢'];

/** Cut to `max` screen columns; a row of the live area that wraps would break its redraw. */
export function clipCells(text: string, max: number): string {
  if (cells(text) <= max) return text;
  let shown = '';
  for (const char of text) {
    if (cells(shown + char) > max - 1) break;
    shown += char;
  }
  return `${shown}…`;
}

function startLive(options: LiveOptions): () => void {
  const write = out.write.bind(out);
  const startedAt = Date.now();
  let tail = ''; // the unfinished line above the area
  let recent = '\n\n'; // to tell whether that text ends in an empty line
  let wrapped = false;
  let paused = false;

  const area = (): string => {
    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    const time = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
    const icon = FRAMES[Math.floor(Date.now() / 180) % FRAMES.length];
    const activity = clipCells(live!.activity.replace(/\s+/g, ' '), Math.max(8, width() - 34));
    const rows = [`${accent(`${icon} ${activity}…`)} ${dim(`(${time} · esc to interrupt)`)}`];
    // leave most of a small window to the answer
    const room = Math.max(0, Math.min(8, (out.rows || 24) - 14));
    rows.push(...options.details().slice(0, room).map((text) => `  ${dim(clipCells(text, width() - 4))}`));
    rows.push(...typed.queued.slice(-3).map((text) => `  ${dim(clipCells(`↳ next: ${text}`, width() - 4))}`));
    let draft = [...typed.draft]; // the end of it, where typing goes on
    while (cells(draft.join('')) > width() - 5) draft = draft.slice(1);
    const hint = draft.length ? '' : dim(clipCells(' type your next message; enter queues it', width() - 5));
    rows.push(rule(), `${accent('❯ ')}${draft.join('')}\x1b[7m \x1b[27m${hint}`, rule(), statusRow(options.status()));
    if (!/\n[ \t]*\n$/.test(recent)) rows.unshift('');
    const column = cells(tail) % width();
    wrapped = Boolean(tail) && column === 0;
    return `${tail ? '\r\n' : ''}${rows.join('\r\n')}\x1b[${rows.length - (tail ? 0 : 1)}A\x1b[${wrapped ? width() : column + 1}G`;
  };
  const draw = (): void => {
    if (!paused) write(`\x1b[?2026h\x1b[?25l\x1b[J${area()}\x1b[?2026l`);
  };
  const hooked = (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    const plainText = stripVTControlCharacters(text);
    const before = `\x1b[J${wrapped ? '\r\n' : ''}`;
    recent = (recent + plainText).slice(-400);
    tail = (tail + plainText).split('\n').at(-1)!;
    return (write as (text: string, ...rest: unknown[]) => boolean)(`\x1b[?2026h${before}${text}${area()}\x1b[?2026l`, ...rest);
  };
  const showCursor = (): void => void write('\x1b[?25h');
  const pause = (): void => {
    if (paused) return;
    paused = true;
    out.write = write;
    write(`\x1b[J${tail ? '\r\n' : ''}\x1b[?25h`);
  };
  const resume = (): void => {
    paused = false;
    tail = '';
    recent = '';
    wrapped = false;
    out.write = hooked as typeof out.write;
    draw();
  };
  live = { activity: 'Thinking', pause, resume, draw };
  const timer = setInterval(draw, 180);
  process.once('exit', showCursor);
  resume();
  return () => {
    clearInterval(timer);
    process.removeListener('exit', showCursor);
    pause();
    live = undefined;
  };
}

/** Collect keys during a turn: Esc interrupts, Enter queues the next message. Returns a stop function. */
export function listenDuringTurn(options: LiveOptions): () => void {
  if (!fullTerminal() || box) return () => undefined; // an open input box has the keyboard already
  const input = process.stdin;
  let pasting = false;
  const onKey = (text: string | undefined, key: readline.Key): void => {
    if (key.name === 'paste-start' || key.name === 'paste-end') pasting = key.name === 'paste-start';
    else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) process.emit('SIGINT');
    else if (key.name === 'return' || key.name === 'enter') {
      if (pasting) typed.draft += NEWLINE;
      else if (typed.draft.trim()) {
        typed.queued.push(typed.draft.trim());
        typed.draft = '';
      }
    } else if (key.name === 'backspace') typed.draft = [...typed.draft].slice(0, -1).join('');
    else if (key.ctrl && key.name === 'u') typed.draft = '';
    else if (key.name === 'tab' && key.shift) options.onShiftTab();
    else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) typed.draft += text;
    if (!pasting) live?.draw();
  };
  turnKeys = {
    listen: () => {
      claimKeyboard();
      input.removeListener('keypress', onKey);
      input.on('keypress', onKey);
      out.write('\x1b[?2004h');
    },
    ignore: () => void input.removeListener('keypress', onKey),
  };
  turnKeys.listen();
  const stopLive = startLive(options);
  return () => {
    stopLive();
    turnKeys?.ignore();
    turnKeys = undefined;
    releaseKeyboard();
    out.write('\x1b[?2004l');
  };
}

/** Lend the keyboard to a question asked in the middle of a turn. */
export async function withKeyboard<T>(ask: () => Promise<T>): Promise<T> {
  turnKeys?.ignore();
  live?.pause();
  try {
    return await ask();
  } finally {
    turnKeys?.listen();
    live?.resume();
  }
}

/** The next message queued while a turn ran. */
export function nextQueued(): string | undefined {
  const next = typed.queued.shift();
  if (next) echoPrompt(next);
  return next?.replaceAll(NEWLINE_MARK, '\n');
}

/** After an interruption, queued messages go back to the input box instead of being sent. */
export function unqueue(): void {
  typed.draft = [...typed.queued.splice(0), typed.draft].filter(Boolean).join(NEWLINE);
}

const echoPrompt = (text: string): void =>
  void out.write(`\n${text.split(NEWLINE_MARK).map((part, index) => highlight(`${index ? ' ' : '❯'} ${part} `)).join('\n')}\n\n`);

/* ---------------------------------------------------------- pick-list */

/** Keys typed before the question was readable must not answer it. */
const IGNORE_KEYS_MS = 250;

interface PickOptions {
  /** One letter per choice. */
  shortcuts?: string;
  /** Typing narrows the list down instead of choosing by number. */
  filter?: boolean;
  /** Shown above the list; the list then leaves nothing on the screen when it closes. */
  title?: string;
  /** Dim text next to each choice. */
  hints?: string[];
}

/** Arrow keys, number or a shortcut letter; null when cancelled. Needs a terminal. */
export const selectOption = (choices: string[], options: PickOptions = {}): Promise<number | null> =>
  withKeyboard(() => pickOne(choices, options));

function pickOne(choices: string[], { shortcuts = '', filter = false, title, hints = [] }: PickOptions): Promise<number | null> {
  return new Promise((resolve) => {
    const input = process.stdin;
    const shownAt = Date.now();
    let selected = 0; // position in `matches`
    let search = '';
    let matches = choices.map((_, index) => index);
    let height = 0; // rows above the cursor
    const flat = choices.map((choice) => choice.replace(/\s+/g, ' '));
    // hints line up behind the longest label, unless one is very long
    const column = Math.min(Math.max(...flat.map((choice, index) => (hints[index] ? cells(choice) : 0))), 34, Math.floor(width() / 2));

    const draw = (): void => {
      const room = Math.max(3, Math.min(10, (out.rows || 24) - 7));
      const first = Math.max(0, Math.min(selected - Math.floor(room / 2), matches.length - room));
      const rows = matches.slice(first, first + room).map((index, at) => {
        const text = clip(`${filter ? '' : `${index + 1}. `}${flat[index]}`, width() - 6);
        const gap = ' '.repeat(Math.max(2, column + (filter ? 2 : 5) - cells(text)));
        const room = width() - 7 - cells(text) - gap.length;
        const hint = hints[index] && room > 8 ? dim(`${gap}${clip(hints[index].replace(/\s+/g, ' '), room)}`) : '';
        return first + at === selected ? `  ${highlight(`❯ ${text} `)}${hint.replace(' ', '')}` : `    ${text}${hint}`;
      });
      if (!matches.length) rows.push(dim('    nothing matches'));
      if (filter && choices.length > room) rows.unshift(`  ${search ? accent(clip(search, width() - 6)) : dim('type to search')}`);
      if (title) rows.unshift(`  ${bold(accent(clip(title, width() - 4)))}`);
      const count = matches.length > room ? `${selected + 1}/${matches.length} · ` : '';
      rows.push(dim(clip(`  ${count}↑↓ enter to choose · esc to ${title ? 'go back' : 'cancel'}`, width() - 1)));
      out.write(`${height ? `\x1b[${height}A` : ''}\r\x1b[J${rows.join('\n')}`);
      height = rows.length - 1;
    };
    const finish = (value: number | null): void => {
      input.removeListener('keypress', onKey);
      input.removeListener('end', onEnd);
      releaseKeyboard();
      out.write(`${height ? `\x1b[${height}A` : ''}\r\x1b[J\x1b[?25h${title ? '' : `  ${dim(value === null ? '✖ cancelled' : `❯ ${clip(choices[value], width() - 6)}`)}\n`}`);
      resolve(value);
    };
    const onEnd = (): void => finish(null);
    const onKey = (text: string | undefined, key: readline.Key): void => {
      if (key.ctrl && key.name === 'c') {
        finish(null);
        process.emit('SIGINT'); // raw mode hides Ctrl+C from the running turn
        return;
      }
      if (Date.now() - shownAt < IGNORE_KEYS_MS) return;
      if (key.name === 'escape') return finish(null);
      if (key.name === 'return' || key.name === 'enter') {
        if (matches.length) finish(matches[selected]);
        return;
      }
      if (key.name === 'up' || key.name === 'down') {
        selected = (selected + (key.name === 'up' ? matches.length - 1 : 1)) % Math.max(1, matches.length);
        return draw();
      }
      if (filter) {
        if (key.name === 'backspace') search = search.slice(0, -1);
        else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) search += text;
        else return;
        const words = search.toLowerCase().split(/\s+/);
        matches = choices.flatMap((choice, index) => (words.every((word) => `${choice} ${hints[index] || ''}`.toLowerCase().includes(word)) ? [index] : []));
        // a match in the name beats one in the description
        const named = (index: number): number => (words.every((word) => choices[index].toLowerCase().includes(word)) ? 0 : 1);
        matches.sort((a, b) => named(a) - named(b));
        selected = 0;
        return draw();
      }
      const typed = (text || '').toLowerCase();
      const picked = /^[1-9]$/.test(typed) ? Number(typed) - 1 : typed ? shortcuts.indexOf(typed) : -1;
      if (picked >= 0 && picked < choices.length) finish(picked);
    };
    claimKeyboard();
    input.on('keypress', onKey);
    input.on('end', onEnd);
    out.write('\x1b[?25l');
    draw();
  });
}

/** One line that is not shown while typed; null when cancelled. Needs a terminal. */
export const readSecret = (question: string): Promise<string | null> => withKeyboard(() => new Promise((resolve) => {
  const input = process.stdin;
  let value = '';
  const finish = (result: string | null): void => {
    input.removeListener('keypress', onKey);
    input.removeListener('end', onEnd);
    releaseKeyboard();
    out.write('\n');
    resolve(result);
  };
  const onEnd = (): void => finish(null);
  const onKey = (text: string | undefined, key: readline.Key): void => {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return finish(null);
    if (key.name === 'return' || key.name === 'enter') return finish(value);
    if (key.name === 'backspace') value = value.slice(0, -1);
    else if (key.ctrl && key.name === 'u') value = '';
    else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) value += text;
    // a few dots show that something arrived, without giving the length away
    out.write(`\r\x1b[2K${question}${dim('•'.repeat(Math.min(12, value.length)))}`);
  };
  claimKeyboard();
  input.on('keypress', onKey);
  input.on('end', onEnd);
  out.write(question);
}));

/* ----------------------------------------------------------- markdown */

const plain = (text: string): string => text;
const cells = (text: string): number =>
  [...stripVTControlCharacters(text)].reduce((sum, char) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]|\p{Emoji_Presentation}/u.test(char) ? 2 : 1), 0);

/**
 * Formats markdown as it streams in: headings, bold, code, lists and quotes,
 * wrapped at word boundaries. Only text whose meaning is still open is held
 * back: an unclosed ** or ` until the end of its line, a table until its end.
 */
export class MarkdownStream {
  private buffer = '';
  private lineStarted = false;
  private fence = '';
  private style: (text: string) => string = plain;
  private wrap = true;
  private hang = '';
  private column = 0;
  private word = '';
  private space = '';
  private previous = ''; // last character shown, to tell **bold** from a/**/b
  private first = true;
  private table: string[] = [];
  private readonly columns: () => number;

  constructor(columns: () => number = width) {
    this.columns = columns;
  }

  push(text: string): string {
    // control characters from a model could rewrite what is on screen
    this.buffer += text.replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
    let shown = '';
    for (let newline = this.buffer.indexOf('\n'); newline !== -1; newline = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (this.first && !line.trim()) continue; // models like to start with blank lines
      if (this.isTableRow(line)) this.table.push(line);
      else shown += this.flushTable() + this.consume(line, true).shown + this.endLine();
    }
    if (!this.buffer.trim() || this.isTableRow(this.buffer)) return shown;
    shown += this.flushTable();
    const partial = this.consume(this.buffer, false);
    this.buffer = partial.rest;
    return shown + partial.shown;
  }

  /** Whatever is held back, ending on a fresh line; the next text starts a new block. */
  end(): string {
    const lastRow = this.isTableRow(this.buffer);
    if (lastRow) this.table.push(this.buffer);
    let shown = this.flushTable();
    if (this.buffer && !lastRow) shown += this.consume(this.buffer, true).shown;
    if (this.lineStarted || this.word) shown += this.endLine();
    this.buffer = '';
    this.fence = '';
    this.first = true;
    return shown;
  }

  private isTableRow(line: string): boolean {
    return !this.lineStarted && !this.fence && /^\s*\|/.test(line);
  }

  private flushTable(): string {
    const lines = this.table;
    this.table = [];
    if (!lines.length) return '';
    const rows = lines.map((line) =>
      line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|').replace(/\*\*(.+?)\*\*|`([^`]+)`/g, '$1$2')));
    const columns = Math.max(...rows.map((row) => row.length));
    const sizes = Array.from({ length: columns }, (_, index) => Math.max(...rows.map((row, at) => (at === 1 ? 1 : cells(row[index] || '')))));
    const isTable = rows.length > 1 && rows[1].every((cell) => /^:?-+:?$/.test(cell));
    // too wide or not a table after all: as written
    if (!isTable || sizes.reduce((sum, size) => sum + size + 3, 4) > this.columns()) {
      return lines.map((line) => `${this.margin()}${line.trim()}\n`).join('');
    }
    const border = (left: string, middle: string, right: string) =>
      `${this.margin()}${dim(left + sizes.map((size) => '─'.repeat(size + 2)).join(middle) + right)}\n`;
    const row = (values: string[], style = plain) =>
      `${this.margin()}${dim('│')}${sizes.map((size, index) => ` ${style(values[index] || '')}${' '.repeat(size - cells(values[index] || ''))} `).join(dim('│'))}${dim('│')}\n`;
    return [border('┌', '┬', '┐'), row(rows[0], bold), border('├', '┼', '┤'), ...rows.slice(2).map((values) => row(values)), border('└', '┴', '┘')].join('');
  }

  private endLine(): string {
    const shown = `${this.flushWord()}\n`;
    this.lineStarted = false;
    this.style = plain;
    this.space = '';
    this.previous = '';
    this.column = 0;
    return shown;
  }

  private consume(text: string, whole: boolean): { shown: string; rest: string } {
    let shown = '';
    if (!this.lineStarted) {
      if (!text && !whole) return { shown, rest: text };
      const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(text);
      if (!whole && (this.fence ? /^\s*[`~]*\s*$/ : /^\s*(#{0,6}|[-*+>]|\d{1,3}[.)]?|`{1,2}|(`{3}|~{3}).*)$/).test(text)) {
        return { shown, rest: text };
      }
      this.lineStarted = true;
      if (whole && fence && (!this.fence || (text.trim().startsWith(this.fence) && !fence[2]))) {
        const opening = !this.fence;
        this.fence = opening ? fence[1] : '';
        const label = opening ? fence[2] || 'code' : '';
        return { shown: `${this.margin()}${dim(opening ? `── ${label}` : '──')}`, rest: '' };
      }
      if (!text && whole) return { shown, rest: '' };
      shown += this.margin();
      this.hang = '  ';
      this.column = 2;
      this.wrap = !this.fence;
      if (!this.fence) {
        const mark = /^(\s*)(?:(#{1,6})|([-*+])|(\d{1,3}[.)])|(>))\s+/.exec(text);
        if (mark) {
          text = text.slice(mark[0].length);
          const lead = mark[3] ? `${mark[1]}${accent('•')} ` : mark[4] ? `${mark[1]}${accent(mark[4])} ` : mark[5] ? dim('│ ') : '';
          if (mark[2]) this.style = (part) => bold(accent(part));
          if (mark[5]) this.style = dim;
          shown += lead;
          this.column += cells(lead);
          this.hang += ' '.repeat(cells(lead));
        }
      }
    }
    if (this.fence || !this.wrap) return { shown: shown + (this.fence ? cyan(text) : text), rest: '' };

    while (text) {
      const run = /^[^`*]+/.exec(text);
      if (run) {
        shown += this.put(run[0], this.style);
        text = text.slice(run[0].length);
        continue;
      }
      const code = /^(`+)(.+?)\1(?!`)/.exec(text);
      const strong = /[\w/]/.test(this.previous) ? null : /^\*\*(?=[^\s*])(.*?[^\s*])\*\*/.exec(text);
      if (code) {
        shown += this.put(code[2], cyan);
        text = text.slice(code[0].length);
      } else if (strong) {
        shown += this.put(strong[1].replace(/`([^`]+)`/g, '$1'), (part) => bold(this.style(part)));
        text = text.slice(strong[0].length);
      } else {
        const undecided = text[0] === '`' || text === '*' || (/^\*\*(\S|$)/.test(text) && !/[\w/]/.test(this.previous));
        if (undecided && !whole) break;
        const literal = /^(`+|\*+)/.exec(text)![0];
        shown += this.put(literal, this.style);
        text = text.slice(literal.length);
      }
    }
    return { shown, rest: text };
  }

  private margin(): string {
    const lead = this.first ? `${accent('●')} ` : '  ';
    this.first = false;
    return lead;
  }

  /** Words are kept whole until a space follows, so a line can break before them. */
  private put(text: string, style: (part: string) => string): string {
    let shown = '';
    for (const part of text.split(/( +)/)) {
      if (!part) continue;
      if (part[0] === ' ') {
        shown += this.flushWord();
        this.space += part;
      } else {
        this.word += style(part);
      }
    }
    this.previous = text.at(-1) || this.previous;
    return shown;
  }

  private flushWord(): string {
    if (!this.word) return '';
    const size = cells(this.word);
    let lead = this.space;
    if (this.column + lead.length + size > this.columns() - 1 && this.column > this.hang.length) {
      lead = `\n${this.hang}`;
      this.column = this.hang.length + size;
    } else {
      this.column += lead.length + size;
    }
    const shown = lead + this.word;
    this.word = '';
    this.space = '';
    return shown;
  }
}
