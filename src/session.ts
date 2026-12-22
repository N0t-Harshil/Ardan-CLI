// Sessions: JSONL transcripts under ~/.ardan/projects/<workdir-slug>/
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, SessionEvent, ToolCall } from './types.ts';

export function configDir(): string {
  return process.env.ARDAN_CONFIG_DIR || path.join(os.homedir(), '.ardan');
}

export function slugFor(cwd: string): string {
  const hash = crypto.createHash('sha1').update(cwd).digest('hex').slice(0, 12);
  return `${path.basename(cwd).toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}-${hash}`;
}

export function projectDir(cwd: string): string {
  return path.join(configDir(), 'projects', slugFor(cwd));
}

export interface SessionMeta {
  id: string;
  file: string;
  created: string;
  updated: string;
  events: number;
  preview: string;
}

/** Event types that make up the conversation (everything else is metadata). */
const REPLAY_TYPES = new Set(['user', 'assistant', 'tool_result', 'summary']);

export class SessionStore {
  readonly id: string;
  readonly file: string;
  readonly cwd: string;

  constructor(cwd: string, sessionId?: string) {
    const dir = projectDir(cwd);
    fs.mkdirSync(dir, { recursive: true });
    this.id = sessionId || `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    this.file = path.join(dir, `${this.id}.jsonl`);
    this.cwd = cwd;
  }

  append(event: Record<string, unknown>): void {
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(event)}\n`, 'utf8');
    } catch {
      /* ignore write failures */
    }
  }

  appendMeta(provider: string, model: string, planMode: boolean): void {
    this.append({
      type: 'meta',
      id: this.id,
      at: new Date().toISOString(),
      cwd: this.cwd,
      provider,
      model,
      planMode,
    });
  }

  appendEvent(event: SessionEvent): void {
    this.append({ ...event });
  }

  /** Store auxiliary envelope events (title, goal) that replay ignores. */
  appendMetaEvent(type: string, fields: Record<string, unknown>): void {
    this.append({ type, at: new Date().toISOString(), ...fields });
  }

  eventsOfType(type: string): Array<Record<string, unknown>> {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      return raw
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is Record<string, unknown> => Boolean(entry))
        .filter((entry) => entry.type === type);
    } catch {
      return [];
    }
  }

  setTitle(title: string): void {
    this.appendMetaEvent('custom-title', { customTitle: title.slice(0, 80) });
  }

  latestTitle(): string | undefined {
    const titles = this.eventsOfType('custom-title');
    if (!titles.length) return undefined;
    const last = titles[titles.length - 1];
    return typeof last.customTitle === 'string' ? last.customTitle : undefined;
  }

  latestGoal(): string | undefined {
    const goals = this.eventsOfType('goal');
    if (!goals.length) return undefined;
    const last = goals[goals.length - 1];
    if (last.action === 'stop') return undefined;
    return typeof last.text === 'string' ? last.text : undefined;
  }

  /**
   * Keep user turns 1..n and drop everything after them.
   * Returns the number of removed events.
   */
  rewind(userTurnsToKeep: number): number {
    const raw = fs.readFileSync(this.file, 'utf8');
    const lines = raw.split('\n');
    let seenUser = 0;
    let cut = -1;
    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]) as { type?: string; text?: string };
        if (parsed.type === 'user') {
          seenUser++;
          if (seenUser > userTurnsToKeep) {
            cut = i;
            break;
          }
          // skip to the last non-user event belonging to this turn
          while (i + 1 < lines.length) {
            try {
              const next = JSON.parse(lines[i + 1]) as { type?: string };
              if (next.type === 'user') break;
              i++;
            } catch {
              i++;
            }
          }
        }
      } catch {
        /* skip unparsable */
      }
    }
    if (cut === -1) return 0;
    // tokens of rewound turns were still spent
    const isUsage = (line: string) => line.startsWith('{"type":"usage"');
    const dropped = lines.slice(cut).filter((line) => line.trim());
    const spent = dropped.filter(isUsage);
    fs.writeFileSync(this.file, [...lines.slice(0, cut).filter(Boolean), ...spent].join('\n') + '\n', 'utf8');
    return dropped.length - spent.length;
  }

  /** Write the transcript as human-readable markdown. */
  exportMarkdown(target: string): string {
    const events = this.readEvents();
    const parts = [`# Ardan session ${this.id}`, '', `cwd: ${this.cwd}`, ''];
    for (const event of events) {
      if (event.type === 'user') {
        parts.push('## User', '', String(event.text || ''), '');
      } else if (event.type === 'assistant') {
        parts.push('## Ardan', '', String(event.text || ''), '');
      } else if (event.type === 'tool_result') {
        parts.push(`> tool ${String(event.toolName || '')} -> ${event.ok ? 'ok' : 'error'}: ${String(event.output || '').slice(0, 300)}`, '');
      } else if (event.type === 'summary') {
        parts.push('## Summary', '', String(event.text || ''), '');
      }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, parts.join('\n'), 'utf8');
    return target;
  }

  readEvents(): SessionEvent[] {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      return raw
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return JSON.parse(line) as { type?: string };
          } catch {
            return null;
          }
        })
        // only conversation events; meta envelopes (session, title, goal) are skipped
        .filter((entry): entry is SessionEvent => Boolean(entry) && REPLAY_TYPES.has(String(entry?.type)));
    } catch {
      return [];
    }
  }

  /** User prompts so far; /rewind and file checkpoints number turns by this. */
  userTurns(): number {
    return this.readEvents().filter((event) => event.type === 'user').length;
  }

  /** Replay events into a ChatMessage[] conversation. */
  replay(): ChatMessage[] {
    const history: ChatMessage[] = [];
    for (const event of this.readEvents()) {
      if (event.type === 'user') {
        history.push({ role: 'user', content: [event.prefix, event.text].filter(Boolean).join('\n\n'), ...(event.images ? { images: event.images } : {}) });
      } else if (event.type === 'assistant') {
        history.push({
          role: 'assistant',
          content: event.text || '',
          toolCalls: (event.toolCalls || []) as ToolCall[],
        });
      } else if (event.type === 'tool_result') {
        history.push({
          role: 'tool',
          toolCallId: event.toolCallId || '',
          content: `[${event.ok ? 'OK' : 'ERROR'}] ${event.output || ''}`,
        });
      } else if (event.type === 'summary') {
        history.push({ role: 'user', content: `[summary of older work] ${event.text}` });
      }
    }
    return history;
  }

  /** Forget attached images, for a model that cannot take them. */
  dropImages(): void {
    const lines = fs.readFileSync(this.file, 'utf8').split('\n').map((line) => {
      if (!line.includes('"images"')) return line;
      const { images: _, ...event } = JSON.parse(line);
      return JSON.stringify(event);
    });
    fs.writeFileSync(this.file, lines.join('\n'), 'utf8');
  }

  /** Everything before the latest user prompt, as text for a summary ('' = nothing to do). */
  olderTranscript(maxChars = 60_000): string {
    const events = this.readEvents();
    return events
      .slice(0, Math.max(0, events.findLastIndex((event) => event.type === 'user')))
      .map((event) => {
        const calls = event.toolCalls?.length ? ` ${JSON.stringify(event.toolCalls).slice(0, 1000)}` : '';
        return `${event.type}: ${(event.text || event.output || '').slice(0, 2000)}${calls}`;
      })
      .join('\n')
      .slice(-maxChars);
  }

  /** With a summary, keep only the latest turn; without one, the last 40 events. */
  compact(summary?: string): void {
    const events = this.readEvents();
    const keep = events.slice(summary ? events.findLastIndex((event) => event.type === 'user') : -40);
    // a tool result without its call is rejected by the APIs
    while (keep[0]?.type === 'tool_result') keep.shift();
    // keep meta envelopes (session header, title, goal) so /sessions still shows them
    let meta: string[] = [];
    try {
      meta = fs.readFileSync(this.file, 'utf8').split('\n').filter((line) => {
        try {
          return line.trim() && !REPLAY_TYPES.has(String(JSON.parse(line).type));
        } catch {
          return false;
        }
      });
    } catch {
      /* new file */
    }
    fs.writeFileSync(this.file, meta.length ? meta.join('\n') + '\n' : '', 'utf8');
    this.append({ type: 'summary', text: summary || `${events.length - keep.length} older events trimmed` });
    for (const event of keep) this.appendEvent(event);
  }

  /** The command run after edits (see /check). Kept in the user's own folder, so a repository cannot set it. */
  static checkFile(cwd: string): string {
    return path.join(projectDir(cwd), 'check.txt');
  }

  /** A new session that starts as a copy of this one. */
  fork(): SessionStore {
    const copy = new SessionStore(this.cwd);
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, copy.file);
    return copy;
  }

  /** What was typed in this folder before, newest first. */
  static recentPrompts(cwd: string, limit = 200): string[] {
    const prompts = new Set<string>();
    for (const { id } of SessionStore.list(cwd).slice(0, 20)) {
      for (const { text } of new SessionStore(cwd, id).eventsOfType('user').reverse()) {
        // [..] marks messages Ardan sent by itself; long ones were pasted
        if (typeof text === 'string' && !text.startsWith('[') && text.length < 2000) prompts.add(text);
        if (prompts.size >= limit) return [...prompts];
      }
    }
    return [...prompts];
  }

  static list(cwd: string): SessionMeta[] {
    const dir = projectDir(cwd);
    try {
      const files = fs
        .readdirSync(dir)
        .filter((file) => file.endsWith('.jsonl'))
        .map((file) => {
          const full = path.join(dir, file);
          const stat = fs.statSync(full);
          const raw = fs.readFileSync(full, 'utf8');
          const lines = raw.split('\n').filter((line) => line.trim());
          let preview = '';
          let title: string | undefined;
          for (const line of lines) {
            try {
              const parsed = JSON.parse(line);
              if (parsed.type === 'custom-title' && parsed.customTitle) {
                title = String(parsed.customTitle);
              }
              if (parsed.type === 'user' && parsed.text && !preview) {
                preview = String(parsed.text).slice(0, 70);
              }
              if (title && preview) break;
            } catch {
              /* ignore */
            }
          }
          return {
            id: file.replace('.jsonl', ''),
            file: full,
            created: stat.birthtime.toISOString(),
            updated: stat.mtime.toISOString(),
            events: lines.length,
            preview: title ? `${title} — ${preview || '(no prompt yet)'}` : preview || '(empty)',
          } satisfies SessionMeta;
        })
        .sort((a, b) => b.updated.localeCompare(a.updated));
      return files;
    } catch {
      return [];
    }
  }
}
