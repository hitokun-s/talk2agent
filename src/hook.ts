import type { Hub, Task } from './hub.js';

/**
 * What a Claude Code hook adds to the conversation. Empty nearly always: hooks run after every
 * step of every session, talking or not.
 */
export function hookOutput(hub: Hub, event: string, show: (task: Task) => object): object {
  const tasks = event === 'PostToolBatch' || event === 'Stop' ? hub.drain() : [];
  if (tasks.length) {
    return context(
      event,
      `The user just said this by voice, while you were working. It may correct, cancel or add to what you are doing, or be something separate. Decide which before you go on, and answer each with talk_reply.\n${JSON.stringify(tasks.map(show), null, 1)}`,
    );
  }
  if (event === 'Stop' && hub.connected && !hub.awaited) {
    return context(event, 'The user is still on the line, and nobody is listening. Call talk_next now.');
  }
  return {};
}

function context(hookEventName: string, additionalContext: string): object {
  return { hookSpecificOutput: { hookEventName, additionalContext } };
}
