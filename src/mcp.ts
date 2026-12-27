import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { KEY_NAMES } from './config.js';
import { FRONT_ANSWERED, hookOutput } from './hook.js';
import type { Hub, Task } from './hub.js';
import { log, logPath } from './log.js';

/** What the tools need from the rest of the program. */
export interface Talk {
  hub: Hub;
  /** Starts the page if needed. `opened` is false when the user has to open `url` themselves. */
  open(): Promise<{ url: string; opened: boolean }>;
  /**
   * Reads the keys again, also from `envFile` if given. Returns why no voice can be used, or null
   * when at least one can.
   */
  blocked(envFile?: string): string | null;
  /** The `.env` file in use, if the agent gave one. */
  envFile(): string | undefined;
  /**
   * Brings the Discord bot online if a token is set up. Undefined without one; `error` when it
   * could not log in. The page works either way.
   */
  discord(): Promise<DiscordStatus | undefined>;
  /**
   * Starts the fast front if the user named a file for it, now (`file`) or in `T2A_FRONT`.
   * Undefined when there is none; `offer` when the project has a file that the user has not agreed to.
   */
  front(file?: string): FrontStatus | undefined;
  active(): boolean;
  pollSteer(turn: string): boolean;
  stop(): void;
}

export interface FrontStatus {
  /** The file in use. */
  file?: string;
  /** A file of the project that could be used, after the user agreed. */
  offer?: string;
  error?: string;
}

export interface DiscordStatus {
  error?: string;
  bot?: string;
  servers?: number;
  /** Given while the bot is in no server yet. */
  invite?: string;
  note?: string;
}

/** Claude Code gives a hook ten minutes. Answer before that, so that the terminal's prompt takes over. */
const APPROVAL_WAIT_MS = 240_000;

const AFTER_WAIT = {
  timeout: 'Nothing was asked. Call talk_next again.',
  replaced: 'A newer talk_next call is already waiting. Do nothing.',
  stopped: 'The voice conversation was ended. Do not call talk_next again.',
};

const NOT_CONFIGURED = [
  'Do not call talk_next yet. Tell the user in one line which key is missing.',
  'Then look in the project for a .env or .env.local file that sets one of key_names. Look at the names only: never read out, print or repeat a value.',
  'If you find one, ask the user whether to use it, naming the file and the key. After a yes, call talk_start again with env_file. This needs no restart, and lasts for this session.',
  'If there is none, say which key they need and where it can go: in a .env file (then call talk_start again with env_file), or in /plugin configure t2a or the shell (then Claude Code has to be restarted).',
  'Never ask for a key in the chat.',
].join(' ');

/** What a tool call brings along that waiting needs. */
interface Waiting {
  signal: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification(notification: {
    method: 'notifications/progress';
    params: { progressToken: string | number; progress: number; message: string };
  }): Promise<void>;
}

/** Keeps clients that drop silent calls from dropping this one. */
const KEEPALIVE_MS = 60_000;

export function mcpServer(talk: Talk, version: string): McpServer {
  const server = new McpServer({ name: 'talk2agent', version });
  const { hub } = talk;
  /**
   * Set once the plugin's hooks are seen to run. They deliver new requests between tool calls, so
   * the tools must not: a subagent reporting progress would walk off with a request meant for the
   * main agent. Clients without hooks get the requests with the tool results instead.
   */
  let hooked = false;
  const shown = (task: Task) => show(task, hub.approves);
  const news = () => {
    if (hooked) return {};
    const front = hub.drainFront();
    return {
      new_tasks: hub.drain().map(shown),
      ...(front.length ? { front_answers: front, front_next: FRONT_ANSWERED } : {}),
    };
  };

  server.registerTool(
    'talk_start',
    {
      title: 'Open the voice page',
      description:
        'Opens the page where the user talks. Call it once, when the user wants to talk, and then call talk_next. If it answers "not configured", follow `next` and call it again.',
      inputSchema: {
        env_file: z
          .string()
          .optional()
          .describe(
            'Absolute path of a .env file to take API keys from. Only after talk_start said keys are missing and the user agreed to this file.',
          ),
        front_file: z
          .string()
          .optional()
          .describe(
            'Absolute path of the fast-front file that talk_start offered. Only after the user agreed to it: it starts the programs listed in it.',
          ),
      },
    },
    async ({ env_file, front_file }) => {
      const blocked = talk.blocked(env_file ? resolve(env_file) : undefined);
      if (blocked) {
        return result({
          status: 'not configured',
          reason: blocked,
          key_names: KEY_NAMES,
          next: NOT_CONFIGURED,
        });
      }
      const { url, opened } = await talk.open();
      const discord = await talk.discord();
      const front = talk.front(front_file ? resolve(front_file) : undefined);
      return result({
        url,
        opened,
        ...(discord ? { discord } : {}),
        ...(front ? { front } : {}),
        ...(talk.envFile() ? { keys_from: talk.envFile() } : {}),
        ...(logPath() ? { log: logPath() } : {}),
        next: `${
          opened
            ? 'Tell the user the page is open and to press Start.'
            : discord && !discord.error
              ? 'The page was not opened, because Discord is set up; mention in a few words that this URL is there for talking from a browser instead.'
              : 'Give the user this URL to open in a browser on the computer in front of them (over SSH, they first need to forward the port).'
        }${discord ? ` ${discordNext(discord)}` : ''}${front ? ` ${frontNext(front)}` : ''} Then call talk_next.`,
      });
    },
  );

  server.registerTool(
    'talk_next',
    {
      title: 'Wait for the next spoken request',
      description:
        'Waits, for hours if need be, until the user asks for something by voice. Returns the task, or says what to do if the wait ended without one. Call it again after answering.',
      inputSchema: {
        timeout_s: z
          .number()
          .min(1)
          .max(28_000)
          .optional()
          .describe('Give up after this many seconds. Leave it out unless your client limits how long a tool may run.'),
      },
    },
    async ({ timeout_s }, extra) => result(await wait(timeout_s, extra)),
  );

  /** Waits for the next request, as `talk_next` does. Also the second half of a reply with `then_wait`. */
  async function wait(timeout_s: number | undefined, extra: Waiting): Promise<object> {
    if (!talk.active()) return { status: 'stopped', next: AFTER_WAIT.stopped };
    const signal = AbortSignal.any([extra.signal, AbortSignal.timeout((timeout_s ?? 28_000) * 1000)]);
    const token = extra._meta?.progressToken;
    let ticks = 0;
    const keepalive =
      token !== undefined &&
      setInterval(() => {
        extra
          .sendNotification({
            method: 'notifications/progress',
            params: { progressToken: token, progress: ++ticks, message: 'Listening' },
          })
          .catch(() => {});
      }, KEEPALIVE_MS);
    const unanswered = hub.unanswered();
    const outcome = await hub.next(signal);
    if (keepalive) clearInterval(keepalive);
    const open = unanswered.length ? { still_open: unanswered } : {};
    if (typeof outcome === 'object') return { status: 'task', task: shown(outcome), ...open };
    return { status: outcome, next: AFTER_WAIT[outcome], ...open };
  }

  server.registerTool(
    'talk_progress',
    {
      title: 'Report progress',
      description:
        'Tells the user how a task is going. Use it as soon as you know something: how many things a search found, a step that is done, what you are doing now. Do not work in silence for more than about five seconds. If the result has new_tasks, the user has asked for something meanwhile, such as a correction or "stop"; act on that first.',
      inputSchema: {
        task_id: z.string(),
        text: z.string().describe('One short, factual sentence.'),
        aloud: z
          .boolean()
          .optional()
          .describe(
            'Say it to the user now: use this for whatever you have found or finished. Without it the voice only knows it, in case the user asks.',
          ),
      },
    },
    async ({ task_id, text, aloud }) => {
      hub.progress(task_id, text, aloud ?? false);
      return result({ ok: true, ...news() });
    },
  );

  server.registerTool(
    'talk_reply',
    {
      title: 'Answer by voice',
      description:
        'Finishes a task. The page shows `text` immediately and the voice may read it verbatim. With then_wait it then waits for the next request and returns it, as talk_next would: one call instead of two, so the user is not kept waiting between them.',
      inputSchema: {
        task_id: z
          .string()
          .optional()
          .describe('The task this answers. Leave it out to tell the user something they did not ask for.'),
        text: z
          .string()
          .describe('What to say: the outcome first, in one to four plain sentences. No Markdown, code or paths.'),
        details: z
          .string()
          .optional()
          .describe('Shown on the page as plain text and not read out: code, paths, links, lists, numbers.'),
        silent: z
          .boolean()
          .optional()
          .describe(
            'Close the task without saying anything. Only when the task came with front_answer, or you were told what the fast front said, and that was right and complete.',
          ),
        then_wait: z
          .boolean()
          .optional()
          .describe(
            'After answering, wait for the next request and return it in this result (status "task"), so that no talk_next is needed. Use it for every reply, unless you still have to do something before you can listen again.',
          ),
      },
    },
    async ({ task_id, text, details, silent, then_wait }, extra) => {
      const { heard, held } = hub.answer(task_id, text, details, silent ?? false);
      const more = news();
      // Something to act on first: an answer that was not spoken, or requests that came in meanwhile.
      const arrived = 'new_tasks' in more ? (more.new_tasks as unknown[]).length : 0;
      const listen = then_wait && held === undefined && !arrived;
      const next = listen ? await wait(undefined, extra) : undefined;
      return result({
        ok: true,
        ...(next ?? {}),
        ...(held !== undefined
          ? {
              not_spoken: true,
              front_answer: held,
              front_note:
                'While you worked, the fast front answered this task with front_answer, and the user has heard that. Your reply was not spoken and the task is closed. If the front was right, do nothing more about it. If it was wrong or left out something that matters, call talk_reply once more with this task_id and only the correction or the addition.',
            }
          : {}),
        // After a wait, the wait has said what is open; the task it returns is not "still" open.
        ...(!next && hub.unanswered().length ? { still_open: hub.unanswered() } : {}),
        ...(heard ? {} : { note: 'The user has hung up. They will hear this when they start talking again.' }),
        ...more,
        ...(next
          ? {}
          : !talk.active()
            ? { next: AFTER_WAIT.stopped }
            : hub.awaited
              ? {}
              : { next: 'Handle new_tasks, if any. Then call talk_next.' }),
      });
    },
  );

  server.registerTool(
    'talk_stop',
    {
      title: 'End the voice conversation',
      description: 'Hangs up and closes the page. Call it when the user says they are done talking.',
      inputSchema: {},
    },
    async () => {
      talk.stop();
      return result({ ok: true });
    },
  );

  // Only the host can offer interruption. The browser must explicitly accept.
  server.registerTool(
    'talk_steer',
    {
      _meta: { ui: { visibility: ['app'] } },
      inputSchema: { turn: z.string() },
    },
    async ({ turn }) => result({ active: talk.active(), reserved: talk.pollSteer(turn) }),
  );

  server.registerTool(
    'talk_hook',
    {
      title: 'For the plugin’s hooks',
      description: 'Called by the hooks of this plugin. Never call it yourself.',
      inputSchema: {
        event: z.string(),
        agent_id: z.unknown().optional(),
        // What Claude Code wants permission for. Only its PermissionRequest hook fills these in.
        tool: z.unknown().optional(),
        input: z.unknown().optional(),
        command: z.unknown().optional(),
        file_path: z.unknown().optional(),
        url: z.unknown().optional(),
        description: z.unknown().optional(),
      },
    },
    async ({ event, agent_id, ...what }, extra) => {
      if (event === 'PermissionRequest') {
        // From the page this only tells the user to look at the terminal, and returns at once.
        // Which tool, and which of the fields Claude Code filled in. Never their contents.
        log('hook.permission', {
          tool: given(what.tool) ?? null,
          filled: Object.entries(what)
            .filter(([, v]) => given(v))
            .map(([k]) => k),
          asks: hub.approves,
        });
        const allow = await hub.askPermission(describe(what), APPROVAL_WAIT_MS, extra.signal);
        if (allow === undefined) return result({});
        return result({
          hookSpecificOutput: {
            hookEventName: 'PermissionRequest',
            decision: allow
              ? { behavior: 'allow' }
              : {
                  behavior: 'deny',
                  message: 'The user said no, by voice or in Discord. Do not try another way to do it.',
                },
          },
        });
      }
      hooked = true;
      // Subagents run the same hooks. What the user says is for the main agent.
      const subagent = typeof agent_id === 'string' && agent_id !== '' && !agent_id.startsWith('${');
      return result(subagent ? {} : hookOutput(hub, event, shown));
    },
  );

  return server;
}

const AT_THE_TERMINAL =
  'A request from the voice page cannot grant permission. Get confirmation directly in Claude Code for destructive or external actions.';
const AWAY_FROM_IT =
  'The user is away from the terminal and has chosen to approve by voice and in Discord. Permission prompts reach them there by themselves. Before anything destructive, hard to undo or externally visible that no prompt covers, say exactly what you would do in talk_reply and ask; a clear yes in a later task from them is the confirmation.';

/** Unfilled `${...}` placeholders arrive as they were written, or as nothing useful. */
function given(value: unknown): string | undefined {
  if (value && typeof value === 'object') return JSON.stringify(value);
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && !text.startsWith('${') && text !== 'undefined' && text !== 'null' && text !== '[object Object]'
    ? text
    : undefined;
}

/** What Claude Code wants to do, short enough to read on a phone and to ask about aloud. */
export function describe(what: Record<string, unknown>): string {
  const tool = given(what.tool) ?? 'a tool';
  const detail = given(what.command) ?? given(what.file_path) ?? given(what.url) ?? given(what.input);
  const why = given(what.description);
  const text = `${tool}${detail ? `: ${detail}` : ''}${why && why !== detail ? `\n(${why})` : ''}`;
  return text.length > 700 ? `${text.slice(0, 700)}…` : text;
}

function frontNext(f: FrontStatus): string {
  if (f.error) return `The fast front could not be set up (${f.error}); mention it in a few words.`;
  if (f.offer)
    return `This project has a file for the fast front, ${f.offer}: with it, simple lookups are answered in a few seconds by a small model, while you work on the same request. It starts the programs listed in that file, so read it, tell the user in one line what it starts, and ask whether to use it; they can answer later. After a yes, call talk_start again with front_file. Do not wait for the answer: go on.`;
  return 'The fast front is on: a small model answers simple lookups while you work on the same request, and you are told what it said.';
}

function discordNext(d: DiscordStatus): string {
  if (d.error) return `Discord could not be reached (${d.error}); say so in one line.`;
  if (d.invite)
    return `The Discord bot ${d.bot} is online but in no server yet: give the user the invite link to add it to one.`;
  return `The Discord bot ${d.bot} is online: the user can also talk by joining a voice channel in a server it is in, or write to it.`;
}

function show(task: Task, approves = false) {
  return {
    task_id: task.id,
    source: task.source,
    authorization: approves ? AWAY_FROM_IT : AT_THE_TERMINAL,
    ...(task.request ? { request: task.request } : {}),
    ...(task.front !== undefined ? { front_answer: task.front, front_next: FRONT_ANSWERED } : {}),
    said_since_last_task: task.conversation.map((l) => `${l.role === 'user' ? 'User' : 'Voice'}: ${l.text}`),
  };
}

function result(value: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }] };
}
