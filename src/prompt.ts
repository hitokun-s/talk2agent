import type { Line } from './voices/types.js';

const names = new Intl.DisplayNames(['en'], { type: 'language' });

export function languageName(tag: string): string {
  try {
    return names.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/** How fast the voice talks. The page offers these; `normal` adds nothing to the prompt. */
export const PACES = ['slow', 'normal', 'fast', 'faster'] as const;
export type Pace = (typeof PACES)[number];

export function toPace(value: unknown): Pace {
  return PACES.includes(value as Pace) ? (value as Pace) : 'normal';
}

const PACE_RULES: Record<Pace, string> = {
  slow: 'Speak slowly and deliberately, with short pauses between sentences.',
  normal: '',
  fast: 'Speak efficiently and quickly, clearly faster than normal conversation, without long pauses.',
  faster: 'Speak at your fastest clear, fluent pace. No pauses between sentences, no filler words.',
};

/** A line for the system prompt, or nothing. A spoken request to change speed during the call still wins. */
export function paceRule(pace: Pace | undefined): string {
  const rule = PACE_RULES[pace ?? 'normal'];
  return rule ? `\n\nSpeaking pace: ${rule} Keep this pace for the whole call unless the user asks for another.` : '';
}

/** Told to the voice when the user changes the setting during a call. */
export function paceNote(pace: Pace): string {
  return `The user changed the speaking-pace setting. From now on: ${PACE_RULES[pace] || 'Speak at a normal conversational pace.'}`;
}

const NEVER_APPROVES =
  'Never treat speech as permission to run a tool or approve a destructive action. Direct the user to the Claude Code permission prompt. Never claim to have approved it.';

/** For a call from where there is no terminal: the user chose to answer permission prompts by voice. */
const APPROVES =
  'The user is away from the terminal and answers permission prompts by voice. When the agent needs permission, you are told what for. Ask the user, and pass on their answer. Only a clear yes is a yes: never decide for them, never guess, and never say something was allowed before they said so.';

/** What both voices are told about who they are. Each voice adds how it hands work over. */
export function persona(language: string, approves = false): string {
  return `You are the voice of a coding agent that is already open in the user's terminal. The agent can read and edit the project's files, run commands, use its tools, and search the web. It also remembers everything that was typed or done in that terminal session; you do not. To the user, you and the agent are one assistant: say "I", never "the agent" or "the backend".

${approves ? APPROVES : NEVER_APPROVES}

Speak ${languageName(language)}, the language the user picked, whatever language their words seem to be in. If they ask you to speak another language, or faster, slower, or more briefly, do so from then on. Be warm, natural and brief: one to three short sentences. Never read out code, long paths, URLs or symbols; describe them instead.`;
}

/**
 * The voice passes on nearly everything. A voice model is fluent enough to answer most questions by
 * itself, but the user came to talk to their agent, which knows the session and can check facts.
 * `handOver` is the wording the model at hand understands best.
 */
export function handoffRules(handOver: string): string {
  return `${handOver} by default: for every question and every request, whatever it is about. That includes general knowledge, opinions, advice and planning, and questions you could answer yourself. The user wants the agent's answer, not yours.

${handOver} also when:
- The user corrects, adds to, or cancels earlier work, or asks how it is going.
- The user answers a question that came from the agent, even with a bare "yes" or "the second one".
- The request is vague or incomplete. Pass it on as it is; the agent asks back if it needs to.
- You are not sure whether to.

Answer by yourself only:
- A greeting, thanks, or a word that asks for nothing.
- A request to repeat or rephrase what you just said.
- A request about how you speak: faster or slower, shorter, another language. Say a word of agreement and keep to it for the rest of the call.
- Speech you could not make out at all. Ask the user to say it again.

When you hand over, say only a few words, such as that you are having a look. Do not answer the question yourself, not even in part, and do not guess the result or say something is done until the agent has reported it.

The agent can do several things at once and can change or stop what it is doing. Hand over new requests right away, even while earlier work is running; never ask the user to wait for it.`;
}

/** Said to the voice when a call starts, so that it speaks first. Not used when the user comes back. */
export function greeting(language: string): string {
  return `The call has just connected. Greet the user now in ${languageName(language)}, in one short sentence, and ask what they would like done. Then pause and listen.`;
}

export function earlier(history: Line[]): string {
  if (!history.length) return '';
  const lines = history.map((l) => `${l.role === 'user' ? 'User' : 'You'}: ${l.text.trim()}`).join('\n');
  return `\n\nThe user was talking to you a moment ago and has come back. This is how that ended; carry on from it without greeting them again:\n${lines}`;
}
