import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const MAX_BYTES = 2 << 20;

/** Where the diagnostic log goes. `T2A_LOG=0` turns it off, `T2A_LOG=<path>` moves it. */
export function logPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const set = env.T2A_LOG?.trim();
  if (set === '0' || set === 'off') return undefined;
  if (set && set !== '1') return set;
  return join(env.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state'), 'talk2agent', 'talk.log');
}

let ready: string | false | undefined;

/**
 * Notes what happened in a call, for working out later why one failed: steps, states and error
 * messages. Never what was said, an API key, or the page's token. A failure to write is ignored;
 * the log must not be able to break a call.
 */
export function log(event: string, data: Record<string, unknown> = {}) {
  try {
    if (ready === undefined) {
      const path = logPath();
      if (path) {
        mkdirSync(dirname(path), { recursive: true });
        let size = 0;
        try {
          size = statSync(path).size;
        } catch {
          // Not there yet.
        }
        if (size > MAX_BYTES) writeFileSync(path, '');
      }
      ready = path ?? false;
    }
    if (!ready) return;
    appendFileSync(ready, `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, ...data })}\n`);
  } catch {
    ready = false;
  }
}
