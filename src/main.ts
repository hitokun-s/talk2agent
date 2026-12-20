import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pkg from '../package.json' with { type: 'json' };
import { openBrowser } from './browser.js';
import { type Config, loadConfig } from './config.js';
import { Hub } from './hub.js';
import { mcpServer } from './mcp.js';
import { TalkServer } from './server.js';
import { fishLive } from './voices/fish-live.js';
import { gptLive } from './voices/gpt-live.js';
import type { Voice } from './voices/types.js';

const voicesOf = (c: Config): Voice[] => [gptLive(c), fishLive(c)]; // Add a voice here.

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

function stop() {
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
  hub.close();
  server?.close();
  // Leaves a moment for "hang up" to reach the provider. Claude Code waits 500 ms at most.
  setTimeout(() => process.exit(0), 250);
}
process.on('SIGINT', leave);
process.on('SIGTERM', leave);
process.stdin.on('end', leave);

await mcp.connect(new StdioServerTransport());
