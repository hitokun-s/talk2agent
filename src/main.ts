import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openBrowser } from './browser.js';
import { loadConfig } from './config.js';
import { Hub } from './hub.js';
import { mcpServer } from './mcp.js';
import { TalkServer } from './server.js';
import { fishLive } from './voices/fish-live.js';
import { gptLive } from './voices/gpt-live.js';
import pkg from '../package.json' with { type: 'json' };

const config = loadConfig();
const voices = [gptLive(config), fishLive(config)]; // Add a voice here.
const hub = new Hub(config.idleMinutes * 60_000);
let server: TalkServer | undefined;

const mcp = mcpServer(
  {
    hub,
    // Every session with the plugin runs this program. Until somebody talks, it does nothing.
    async open() {
      if (!server) {
        const s = new TalkServer(hub, voices, config.defaultVoice);
        await s.listen(config.port);
        server = s;
      }
      const opened = server.pageOpen || (config.openBrowser && openBrowser(server.url));
      return { url: server.url, opened };
    },
    blocked() {
      const why = voices.map((v) => v.unavailable());
      return why.includes(null) ? null : voices.map((v, i) => `${v.label} ${why[i]}`).join('; ');
    },
    stop() {
      hub.stop();
      hub.release();
      server?.close();
      server = undefined;
    },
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
