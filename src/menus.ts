// What a slash command shows when it is typed alone: a list to choose from.
// Every choice ends in the same command typed out in full ("/effort high"), so
// a menu can do nothing that cannot also be typed or scripted.
import { listInstallable, installedPlugins } from './plugins/install.ts';
import { readSchedule, scheduleLabel } from './plugins/scheduler.ts';
import { accent, dim, readUserLine, yellow } from './render.ts';
import { SessionStore } from './session.ts';
import type { AgentDef, CustomCommand, OutputStyle, SkillDef } from './plugins/loader.ts';
import type { BgTask } from './tools/bash.ts';
import type { Settings } from './types.ts';
import { selectOption } from './ui.ts';

/** What the menus need to know about the running session. */
export interface MenuState {
  workdir: string;
  sessionId: string;
  settings: Settings;
  commands: Record<string, string>;
  plugins: { commands: CustomCommand[]; agents: AgentDef[]; skills: SkillDef[] };
  styles: OutputStyle[];
  activeStyle?: string;
  check: string;
  goal?: string;
  planMode: boolean;
  /** Texts of the user's messages in this session. */
  prompts: string[];
  mcp: Array<{ name: string; address: string; state: 'connected' | 'login' | 'failed'; tools: number; web: boolean; loggedIn: boolean }>;
  background: BgTask[];
}

/** [label, hint, value] */
type Entry<T> = [string, string, T];
/** A command to run, null when closed, undefined when there is nothing to choose. */
type Choice = string | null | undefined;

async function pick<T>(title: string, entries: Array<Entry<T>>, filter = entries.length > 9): Promise<T | null> {
  const at = await selectOption(entries.map(([label]) => label), { title, hints: entries.map(([, hint]) => hint), filter });
  return at === null ? null : entries[at][2];
}

/** One typed line; null when left empty. */
const ask = async (question: string): Promise<string | null> => (await readUserLine(`  ${question} ${accent('❯')} `)).trim() || null;

const sure = (question: string, command: string): Promise<string | null> =>
  pick(question, [['No, keep it', '', null], ['Yes', '', command]]);

const slug = (text: string): string => text.toLowerCase().replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '');

/** Collections known to work, for people who do not have a source at hand. */
const COLLECTIONS: Array<Entry<string>> = [
  ['anthropics/skills', 'documents, design, testing and more, by Anthropic', 'anthropics/skills'],
  ['anthropics/claude-plugins-official', 'plugins for code review, commits, front end...', 'anthropics/claude-plugins-official'],
  ['obra/superpowers', 'working methods: planning, debugging, test first', 'obra/superpowers'],
  ['wshobson/agents', 'a large set of specialised agents', 'wshobson/agents'],
];

const SERVERS: Array<Entry<string>> = [
  ['context7', 'current documentation of libraries', 'context7 https://mcp.context7.com/mcp'],
  ['playwright', 'use a real browser: open pages, click, screenshot', 'playwright -- npx -y @playwright/mcp@latest'],
  ['linear', 'issues and projects (browser login)', 'linear https://mcp.linear.app/mcp'],
  ['notion', 'pages and databases (browser login)', 'notion https://mcp.notion.com/mcp'],
  ['sentry', 'errors from your apps (browser login)', 'sentry https://mcp.sentry.dev/mcp'],
  ['huggingface', 'models, datasets and papers', 'huggingface https://huggingface.co/mcp'],
];

async function pickPart(source: string): Promise<Choice> {
  console.log(dim(`  looking at ${source} ...`));
  const parts = await listInstallable(source);
  if (parts.length === 1) return `/plugins install ${parts[0].source}`;
  return await pick(`What to install from ${source}`, parts.map((part): Entry<string> => [part.name, part.hint, `/plugins install ${part.source}`]), true);
}

const menus: Record<string, (state: MenuState) => Promise<Choice>> = {
  '/help': ({ commands }) =>
    pick('All commands', Object.entries(commands).filter(([name]) => name !== '/help' && name !== '/quit').map(([name, hint]): Entry<string> => [name, hint, name])),

  '/plugins': async ({ plugins }) => {
    const installed = installedPlugins();
    const choice = await pick('Plugins', [
      ['Browse collections', 'pick from well-known plugins and skills', 'browse'],
      ['Install from a source', 'GitHub owner/repo, git address or folder', 'install'],
      ...installed.map((name): Entry<string> => [name, 'installed: update or remove', `=${name}`]),
      ...(installed.length > 1 ? [['Update all', '', '/plugins update'] as Entry<string>] : []),
      ...(plugins.commands.length + plugins.agents.length + plugins.skills.length ? [['Show everything they add', 'commands, sub-agents and skills', '/plugins contents'] as Entry<string>] : []),
    ]);
    if (choice === 'browse') {
      const from = await pick('Collections on GitHub, made by others: install only what you trust', COLLECTIONS);
      return from && await pickPart(from);
    }
    if (choice === 'install') {
      const from = await ask('owner/repo, git address or ./folder');
      return from && await pickPart(from);
    }
    if (!choice?.startsWith('=')) return choice;
    const name = choice.slice(1);
    const action = await pick(name, [['Update', 'get the newest version', 'update'], ['Remove', '', 'remove']]);
    return action === 'remove' ? await sure(`Remove ${name}?`, `/plugins remove ${name}`) : action && `/plugins update ${name}`;
  },

  '/skills': async ({ plugins }) => {
    const choice = await pick('Skills', [
      ...plugins.skills.filter((skill) => skill.userInvocable).map((skill): Entry<string> => [skill.name, skill.description, `/${skill.name}`]),
      ['Create a new skill', 'say what it should do, the model writes it', 'new'],
      ['Get more', 'browse and install', '/plugins'],
    ]);
    if (choice !== 'new' && choice !== '/plugins' && choice) {
      const extra = await ask('What should it work on? (Enter for nothing special)');
      return extra ? `${choice} ${extra}` : choice;
    }
    return choice === 'new' ? await describeNew('/skills', 'What should the skill teach the model?') : choice;
  },

  '/agents': async ({ plugins }) => {
    const choice = await pick('Sub-agents', [
      ...plugins.agents.map((agent): Entry<string> => [agent.name, agent.description, `=${agent.name}`]),
      ['Create a new sub-agent', 'say what it is for, the model writes it', 'new'],
      ['Get more', 'browse and install', '/plugins'],
    ]);
    if (choice === 'new') return await describeNew('/agents', 'What is the sub-agent for?');
    if (!choice?.startsWith('=')) return choice;
    const job = await ask(`What should ${choice.slice(1)} do?`);
    return job && `/agents run ${choice.slice(1)} ${job}`;
  },

  '/mcp': async ({ mcp }) => {
    const states = { connected: 'connected', login: 'needs a login', failed: 'not connected' };
    const choice = await pick('MCP servers: extra tools for the model', [
      ...mcp.map((server): Entry<string> => [
        `${server.state === 'connected' ? '●' : '✖'} ${server.name}`,
        `${states[server.state]}${server.state === 'connected' ? `, ${server.tools} tools` : ''} · ${server.address}`,
        `=${server.name}`,
      ]),
      ['Add a known server', 'documentation, browser, Linear, Notion...', 'known'],
      ['Add another server', 'a web address or a command', 'add'],
    ]);
    if (choice === 'known') {
      const known = await pick('Which server?', SERVERS.filter(([name]) => !mcp.some((server) => server.name === name)));
      return known && `/mcp add ${known}`;
    }
    if (choice === 'add') {
      const target = await ask('Web address (https://...) or command (npx -y ...)');
      const name = target && slug((await ask('A short name for it')) || '');
      return name ? `/mcp add ${name} ${/^https?:/.test(target!) ? '' : '-- '}${target}` : null;
    }
    const server = mcp.find((entry) => `=${entry.name}` === choice);
    if (!server) return null;
    const action = await pick(server.name, [
      ...(server.state === 'connected' ? [['Show its tools', '', 'tools'] as Entry<string>] : []),
      ...(server.web && server.state !== 'connected' ? [['Log in with the browser', '', 'login'] as Entry<string>] : []),
      ['Connect again', '', 'connect'],
      ...(server.loggedIn ? [['Log out', '', 'logout'] as Entry<string>] : []),
      ['Remove', '', 'remove'],
    ]);
    return action === 'remove' ? await sure(`Remove ${server.name}?`, `/mcp remove ${server.name}`) : action && `/mcp ${action} ${server.name}`;
  },

  '/permissions': async ({ settings }) => {
    const rules = (['allow', 'deny'] as const).flatMap((kind) => (settings.permissionRules?.[kind] || []).map((rule): Entry<string> =>
      [`${kind === 'allow' ? 'Always allowed' : 'Never allowed'}: ${rule}`, 'choose to remove', `/permissions remove ${rule}`]));
    const mark = (mode: string): string => (settings.permissions === mode ? '  ✔' : '');
    const choice = await pick('When should Ardan ask first?', [
      [`Ask before changes and commands${mark('ask')}`, 'the safe default', '/permissions ask'],
      [`Change files freely, ask before commands${mark('acceptEdits')}`, '', '/permissions acceptEdits'],
      [`Never ask${mark('bypass')}`, 'only for a throwaway copy or container', '/permissions bypass'],
      ['Always allow one command', 'e.g. npm test', 'allow'],
      ['Never allow something', 'e.g. git push *', 'deny'],
      ...rules,
    ]);
    if (choice !== 'allow' && choice !== 'deny') return choice;
    const rule = await ask('Command (* stands for anything), or a rule like Read(.env*)');
    return rule && `/permissions ${choice} ${/^[\w*-]+\(.*\)$/.test(rule) ? rule : `Bash(${rule})`}`;
  },

  '/effort': ({ settings }) => pick('How hard should the model think?', (['low', 'medium', 'high'] as const).map((level): Entry<string> =>
    [`${level}${settings.reasoningEffort === level ? '  ✔' : ''}`, { low: 'fast and cheap', medium: 'balanced', high: 'slower, for hard problems' }[level], `/effort ${level}`])),

  '/output-style': async ({ styles, activeStyle }) => (styles.length ? await pick('How should answers be written?', [
    [`default${activeStyle ? '' : '  ✔'}`, 'short and direct', '/output-style default'],
    ...styles.map((style): Entry<string> => [`${style.name}${style.name === activeStyle ? '  ✔' : ''}`, style.description, `/output-style ${style.name}`]),
  ]) : undefined),

  '/rewind': async ({ prompts }) => {
    if (!prompts.length) return undefined;
    const keep = await pick('Go back to before which message?', prompts.map((text, index): Entry<number> => [text, '', index]).reverse(), prompts.length > 9);
    if (keep === null) return null;
    return await pick('What should go back?', [
      ['Conversation and files', 'undoes the edits made since then', `/rewind ${keep} files`],
      ['Only the conversation', 'files stay as they are', `/rewind ${keep}`],
    ]);
  },

  '/sessions': async ({ workdir, sessionId }) => {
    const sessions = SessionStore.list(workdir).filter((session) => session.id !== sessionId && session.preview !== '(empty)');
    if (!sessions.length) return undefined;
    const id = await pick('Earlier sessions in this folder', sessions.map((session): Entry<string> =>
      [session.preview, new Date(session.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), session.id]), true);
    if (!id) return null;
    const action = await pick('This session', [['Continue it', '', 'resume'], ['Delete it', '', 'delete']]);
    return action === 'delete' ? await sure('Delete this session for good?', `/sessions delete ${id}`) : action && `/resume ${id}`;
  },

  '/schedule': async ({ workdir }) => {
    const choice = await pick('Planned prompts: they run while Ardan is open', [
      ...readSchedule(workdir).map((task): Entry<string> => [task.prompt, `${scheduleLabel(task)} · choose to delete`, `/schedule remove ${task.id}`]),
      ['Plan a new prompt', '', 'add'],
    ]);
    if (choice !== 'add') return choice?.startsWith('/schedule remove') ? await sure('Delete this planned prompt?', choice) : choice;
    const kind = await pick('When?', [['Every few minutes', '', 'every'], ['Every day', '', 'daily'], ['Once', '', 'at']]);
    const time = kind && await ask({ every: 'How many minutes apart?', daily: 'At what time? (e.g. 09:30)', at: 'When? (e.g. 2026-12-31T09:30)' }[kind]!);
    const prompt = time && await ask('What should Ardan do then?');
    return prompt ? `/schedule add ${kind}:${time}${kind === 'every' ? 'm' : ''} ${prompt}` : null;
  },

  '/hooks': async ({ settings }) => {
    const existing = Object.entries(settings.hooks || {}).flatMap(([event, entries]) => entries.map((entry, index): Entry<string> =>
      [entry.command, `${event}${entry.matcher ? ` ${entry.matcher}` : ''} · choose to remove`, `/hooks remove ${event} ${index + 1}`]));
    const choice = await pick('Hooks: your own commands at certain moments', [...existing, ['Add a hook', '', 'add']]);
    if (choice !== 'add') return choice ? await sure('Remove this hook?', choice) : null;
    const event = await pick('When should it run?', [
      ['Before a tool runs', 'can block it', 'PreToolUse'],
      ['After a tool ran', 'e.g. format changed files', 'PostToolUse'],
      ['When you send a message', 'can block it', 'UserPromptSubmit'],
      ['When Ardan finishes', 'can send it back to work', 'Stop'],
      ['When Ardan needs you', 'a question or a finished task', 'Notification'],
      ['When a session starts', '', 'SessionStart'],
      ['When a session ends', '', 'SessionEnd'],
    ]);
    if (!event) return null;
    const matcher = !event.endsWith('ToolUse') ? '*' : await pick('For which tools?', [
      ['File changes', '', 'Edit|Write'], ['Commands', '', 'Bash|PowerShell'], ['All tools', '', '*'],
    ]);
    const command = matcher && await ask('Command to run');
    return command && `/hooks add ${event} ${matcher} ${command}`;
  },

  '/tasks': async ({ background }) => {
    if (!background.length) return undefined;
    const id = await pick('Programs in the background', background.map((task): Entry<string> =>
      [task.command, task.done ? `finished, exit ${task.code ?? 'by signal'}` : `running for ${Math.round((Date.now() - task.started) / 1000)}s`, task.id]));
    const running = background.some((task) => task.id === id && !task.done);
    return id && await pick(id, [['Show its output', '', `/tasks output ${id}`], ...(running ? [['Stop it', '', `/tasks stop ${id}`] as Entry<string>] : [])]);
  },

  '/check': async ({ check }) => {
    const choice = await pick(check ? `After edits, Ardan runs: ${check}` : 'Run a command after every edit; the model fixes what fails', [
      [check ? 'Use another command' : 'Set the command', 'e.g. npm test', 'set'],
      ...(check ? [['Stop checking', '', '/check off'] as Entry<string>] : []),
    ]);
    if (choice !== 'set') return choice;
    const command = await ask('Command');
    return command && `/check ${command}`;
  },

  '/goal': async ({ goal }) => {
    const choice = goal ? await pick(`Goal: ${goal}`, [['Set another goal', '', 'set'], ['Clear it', '', '/goal stop']]) : 'set';
    if (choice !== 'set') return choice;
    const text = await ask('What are you working towards?');
    return text && `/goal ${text}`;
  },

  '/search': async () => {
    const query = await ask('Search the web for');
    return query && `/search ${query}`;
  },

  '/memory': () => pick('Project memory: ARDAN.md is read at the start of every session', [
    ['Open it in an editor', '', '/memory open'],
    ['Add a line for this project', 'something the model should always know here', 'add'],
    ['Add a line for all projects', 'how you like things done', 'add-everywhere'],
    ['Let the model write it', 'it studies the project first', '/init'],
  ]).then(async (choice) => {
    if (choice !== 'add' && choice !== 'add-everywhere') return choice;
    const note = await ask('What should it remember?');
    return note && `/memory ${choice} ${note}`;
  }),

  '/config': ({ settings, check, planMode }) => pick('Settings', [
    ['Model', 'pick another model', '/model'],
    ['Provider', 'another AI provider or key', '/provider'],
    ['Permissions', settings.permissions, '/permissions'],
    ['Thinking effort', settings.reasoningEffort || 'not set', '/effort'],
    ['Show the model\'s thinking', settings.alwaysThinking ? 'on' : 'off', `/config thinking ${settings.alwaysThinking ? 'off' : 'on'}`],
    ['Plan mode', planMode ? 'on' : 'off', `/plan ${planMode ? 'off' : 'on'}`],
    ['Check after edits', check || 'off', '/check'],
    ['Answer style', '', '/output-style'],
    ['Colours', settings.theme || 'dark', '/theme'],
    ['Sound when done or asking', settings.bell === false ? 'off' : 'on', `/config bell ${settings.bell === false ? 'on' : 'off'}`],
    ['Open the settings file', 'everything else', '/config open'],
  ], false),
};

async function describeNew(command: string, question: string): Promise<string | null> {
  const purpose = await ask(question);
  const name = purpose && slug((await ask('A short name for it')) || '');
  return name ? `${command} new ${name} ${purpose}` : null;
}

/** Menus one usually does several things in; the others close after a choice. */
export const STAYS_OPEN = new Set(['/plugins', '/mcp', '/permissions', '/hooks', '/schedule', '/config']);
export const ALIASES: Record<string, string> = { '/plugin': '/plugins' };

/** Show the menu of `command`. A command to run, null when closed, undefined when it has none to show. */
export async function openMenu(command: string, state: MenuState): Promise<Choice> {
  try {
    return await menus[command]?.(state);
  } catch (error) {
    console.log(yellow(`  ✖ ${(error as Error).message}`));
    return null;
  }
}
