import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pkg from '../package.json' with { type: 'json' };
import { openBrowser } from './browser.js';
import { type Config, loadConfig } from './config.js';
import { DiscordFront } from './discord.js';
import { discordPort } from './discord-client.js';
import { FrontDesk, McpTools, readFrontFile } from './front.js';
import { Hub } from './hub.js';
import { log } from './log.js';
import { type FrontStatus, mcpServer } from './mcp.js';
import { TalkServer } from './server.js';
import { fishLive } from './voices/fish-live.js';
import { gptLive, gptLiveDirect } from './voices/gpt-live.js';
import { chatCompletions } from './voices/llm.js';
import type { Voice } from './voices/types.js';

const voicesOf = (c: Config): Voice[] => [gptLive(c), fishLive(c)]; // Add a voice here.
/** Where there is no browser. The first that can be used is the default, as on the page. */
const directOf = (c: Config): Voice[] => [gptLiveDirect(c), fishLive(c)];

let server: TalkServer | undefined;
let config: Config;
try {
  config = loadConfig();
} catch {
  // A broken T2A_ENV_FILE is reported when the user wants to talk, not by failing to start.
  config = loadConfig({ ...process.env, T2A_ENV_FILE: '' });
}
let voices = voicesOf(config);
/** A `.env` file the user agreed to in this session. */
let envFile: string | undefined;
const hub = new Hub(config.idleMinutes * 60_000);

/**
 * Reads the keys and voice settings again, so that what was set up after Claude Code started
 * counts without a restart. Returns what went wrong, if anything; then nothing has changed.
 */
function configure(file?: string): string | null {
  try {
    config = loadConfig(process.env, file ?? envFile);
  } catch (e) {
    return (e as Error).message;
  }
  if (file) envFile = file;
  voices = voicesOf(config);
  server?.hello();
  return null;
}

let frontTools: McpTools | undefined;
/** A front file the user agreed to in this session. */
let frontFile: string | undefined;

/**
 * Sets up the fast front, if a file for it is named and there is a key for the small model. Its
 * servers start here, when somebody wants to talk, and not with every Claude Code session.
 * `file` is one the user has just agreed to.
 */
function openFront(file?: string): FrontStatus | undefined {
  if (file) frontFile = file;
  const path = frontFile ?? config.front;
  if (!path) return config.frontOffer && config.llmKey ? { offer: config.frontOffer } : undefined;
  if (!config.llmKey) return { error: 'the fast front needs a key for the small model (OpenAI, or T2A_LLM_*)' };
  if (frontTools) return { file: path };
  try {
    const { file: listed, notes } = readFrontFile(path);
    const tools = new McpTools(listed, config.projectDir);
    const desk = new FrontDesk(
      chatCompletions(config),
      () => tools.list(),
      () => notes,
    );
    hub.frontDesk = (request, signal) => desk.answer(request, signal);
    frontTools = tools;
    void tools.list();
    return { file: path };
  } catch (e) {
    log('front.config_failed', { message: (e as Error).message });
    return { error: (e as Error).message };
  }
}

function closeFront() {
  hub.frontDesk = undefined;
  frontTools?.close();
  frontTools = undefined;
}

let discord: DiscordFront | undefined;

/** Discord has no browser, so a voice is used there in the form whose audio passes through this program. */
function voiceForDiscord(): Voice | string {
  const through = directOf(config);
  const usable = through.filter((v) => !v.unavailable());
  return (
    usable.find((v) => v.id === config.defaultVoice) ??
    usable[0] ??
    (through.map((v) => `${v.label} ${v.unavailable()}`).join('; ') || 'no voice can be used without the page')
  );
}

function stop() {
  closeFront();
  discord?.stop();
  discord = undefined;
  hub.stop();
  hub.release();
  server?.close();
  server = undefined;
}

const mcp = mcpServer(
  {
    hub,
    // Every session with the plugin runs this program. Until somebody talks, it does nothing.
    async open() {
      if (!server) {
        const s = new TalkServer(
          hub,
          () => voices,
          () => config.defaultVoice,
          stop,
        );
        await s.listen(config.port);
        server = s;
      }
      const opened = server.pageOpen || (config.openBrowser && openBrowser(server.url));
      return { url: server.url, opened };
    },
    blocked(file) {
      const failed = configure(file);
      if (failed) return failed;
      const why = voices.map((v) => v.unavailable());
      return why.includes(null) ? null : voices.map((v, i) => `${v.label} ${why[i]}`).join('; ');
    },
    async discord() {
      if (!config.discordToken) return undefined;
      if (!discord) {
        const front = new DiscordFront(
          hub,
          discordPort(config.discordToken, config.discordUser),
          voiceForDiscord,
          () => ({
            language: config.language,
            pace: config.pace,
          }),
        );
        try {
          await front.start();
        } catch (e) {
          front.stop();
          return { error: (e as Error).message };
        }
        discord = front;
      }
      const { bot, servers, invite, reads } = discord.info!;
      return {
        bot,
        servers,
        ...(servers ? {} : { invite }),
        ...(reads
          ? {}
          : {
              note: 'The Message Content intent is off for this bot, so it only reads direct messages and messages that mention it.',
            }),
      };
    },
    front: (file) => {
      if (file && frontTools) closeFront();
      return openFront(file);
    },
    envFile: () => envFile,
    active: () => !!server,
    pollSteer: (turn) => server?.pollSteer(turn) ?? false,
    stop,
  },
  pkg.version,
);

let leaving = false;
function leave() {
  if (leaving) return;
  leaving = true;
  closeFront();
  discord?.stop();
  hub.close();
  server?.close();
  // Leaves a moment for "hang up" to reach the provider. Claude Code waits 500 ms at most.
  setTimeout(() => process.exit(0), 250);
}
process.on('SIGINT', leave);
process.on('SIGTERM', leave);
process.stdin.on('end', leave);

await mcp.connect(new StdioServerTransport());
