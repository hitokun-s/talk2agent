import type { Hub, Task } from './hub.js';

/** Said with every answer of the fast front that reaches the agent. */
export const FRONT_ANSWERED =
  'The fast front looked this up and has already said it to the user. Check it against what you know. If it is right and complete, close the task with talk_reply and silent: true, and stop working on it. If it is wrong or leaves out something that matters, answer with talk_reply as usual, with only the correction or the addition.';

/**
 * What a Claude Code hook adds to the conversation. Empty nearly always: hooks run after every
 * step of every session, talking or not.
 */
export function hookOutput(hub: Hub, event: string, show: (task: Task) => object): object {
  const between = event === 'PostToolBatch' || event === 'Stop';
  const tasks = between ? hub.drain() : [];
  const front = between ? hub.drainFront() : [];
  const parts: string[] = [];
  if (tasks.length)
    parts.push(
      `The user just said this by voice, while you were working. It may correct, cancel or add to what you are doing, or be something separate. Decide which before you go on, and answer each with talk_reply.\n${JSON.stringify(tasks.map(show), null, 1)}`,
    );
  if (front.length) parts.push(`${FRONT_ANSWERED}\n${JSON.stringify(front, null, 1)}`);
  if (parts.length) return context(event, parts.join('\n\n'));
  if (event === 'Stop' && hub.connected && !hub.awaited) {
    return context(event, 'The user is still on the line, and nobody is listening. Call talk_next now.');
  }
  return {};
}

function context(hookEventName: string, additionalContext: string): object {
  return { hookSpecificOutput: { hookEventName, additionalContext } };
}
