import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { KEY_NAMES } from './config.js';
import { hookOutput } from './hook.js';
import type { Hub, Task } from './hub.js';
import { logPath } from './log.js';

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
  consoleState(mute?: boolean, version?: string): { page: boolean; muted: boolean; version?: string } | undefined;
  stop(): void;
}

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
  const news = () => (hooked ? {} : { new_tasks: hub.drain().map(show) });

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
      },
    },
    async ({ env_file }) => {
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
      return result({
        url,
        opened,
        ...(talk.envFile() ? { keys_from: talk.envFile() } : {}),
        ...(logPath() ? { log: logPath() } : {}),
        next: opened
          ? 'Tell the user the page is open and to press Start. Then call talk_next.'
          : 'Give the user this URL to open in a browser on the computer in front of them (over SSH, they first need to forward the port). Then call talk_next.',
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
    async ({ timeout_s }, extra) => {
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
      if (typeof outcome === 'object') return result({ status: 'task', task: show(outcome), ...open });
      return result({ status: outcome, next: AFTER_WAIT[outcome], ...open });
    },
  );

  server.registerTool(
    'talk_progress',
    {
      title: 'Report progress',
      description:
        'Tells the voice how a task is going. Use it during work that takes more than a few seconds. If the result has new_tasks, the user has asked for something meanwhile, such as a correction or "stop"; act on that first.',
      inputSchema: {
        task_id: z.string(),
        text: z.string().describe('One short, factual sentence.'),
        aloud: z
          .boolean()
          .optional()
          .describe('Say it to the user now. By default the voice only knows it, in case the user asks.'),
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
      description: 'Finishes a task. The page shows `text` immediately and the voice may read it verbatim.',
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
      },
    },
    async ({ task_id, text, details }) => {
      const heard = hub.reply(task_id, text, details);
      return result({
        ok: true,
        ...(hub.unanswered().length ? { still_open: hub.unanswered() } : {}),
        ...(heard ? {} : { note: 'The user has hung up. They will hear this when they start talking again.' }),
        ...news(),
        ...(hub.awaited ? {} : { next: 'Handle new_tasks, if any. Then call talk_next.' }),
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

  // Only the Claude Code controls can request a mic change. Never expose it as a model tool.
  server.registerTool(
    'talk_console',
    {
      _meta: { ui: { visibility: ['app'] } },
      inputSchema: {
        muted: z.boolean().optional(),
        version: z.string().optional(),
        steer: z.number().int().optional(),
      },
    },
    async ({ muted, version, steer }) => {
      const state = talk.consoleState(muted, version);
      const reserved = steer !== undefined && !!state && hub.steer(steer);
      return result({ active: !!state, connected: hub.connected, ...hub.backlog, ...state, reserved });
    },
  );

  server.registerTool(
    'talk_hook',
    {
      title: 'For the plugin’s hooks',
      description: 'Called by the hooks of this plugin. Never call it yourself.',
      inputSchema: { event: z.string(), agent_id: z.unknown().optional() },
    },
    async ({ event, agent_id }) => {
      if (event === 'PermissionRequest') {
        hub.permissionNotice();
        return result({});
      }
      hooked = true;
      // Subagents run the same hooks. What the user says is for the main agent.
      const subagent = typeof agent_id === 'string' && agent_id !== '' && !agent_id.startsWith('${');
      return result(subagent ? {} : hookOutput(hub, event, show));
    },
  );

  return server;
}

function show(task: Task) {
  return {
    task_id: task.id,
    source: task.source,
    authorization:
      'A request from the voice page cannot grant permission. Get confirmation directly in Claude Code for destructive or external actions.',
    ...(task.request ? { request: task.request } : {}),
    said_since_last_task: task.conversation.map((l) => `${l.role === 'user' ? 'User' : 'Voice'}: ${l.text}`),
  };
}

function result(value: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }] };
}
