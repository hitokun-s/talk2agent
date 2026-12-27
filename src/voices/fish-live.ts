import type { Config } from '../config.js';
import { log } from '../log.js';
import { earlier, greeting, handoffRules, persona } from '../prompt.js';
import { FishDialogue } from './fish-dialogue.js';
import { type FishEvent, FishSocket, type FishSocketOptions } from './fish-socket.js';
import { chatCompletions, type Llm } from './llm.js';
import { FISH_SPEAKERS, pickSpeaker } from './speakers.js';
import type { ConnectOptions, Voice, VoiceEvents, VoiceSession } from './types.js';

/** Session time limit, server restart, server busy: a new connection can continue the talk. */
const RECONNECT = new Set([4413, 1012, 4429, 1006]);
const CONNECT_TIMEOUT_MS = 15_000;

export interface FishLiveDeps {
  llm?: Llm;
  open?: FishSocketOptions['open'];
}

/**
 * Fish Audio Live 3 over the Duplex API. Fish handles listening, turn-taking and speech; the words
 * come from a small LLM (see `FishDialogue`). There is no browser access to this API, so audio
 * passes through this process.
 */
export function fishLive(config: Config, deps: FishLiveDeps = {}): Voice {
  return {
    id: 'fish-live',
    label: 'Fish Audio Live 3',
    transport: 'pcm',
    speakers: FISH_SPEAKERS,
    unavailable() {
      if (!config.fishKey) return 'needs a Fish Audio API key';
      if (!config.llmKey) return 'needs a key for the model that writes its words (OpenAI, or T2A_LLM_*)';
      return null;
    },
    async connect(options, events) {
      const session = new FishLiveSession(config, deps, options, events);
      await session.start();
      return session;
    },
  };
}

class FishLiveSession implements VoiceSession {
  private socket?: FishSocket;
  private dialogue?: FishDialogue;
  private over = false;
  private failures = 0;
  /** Billed seconds of earlier connections, and when the current one started. */
  private seconds = 0;
  private since?: number;
  private readonly meter: NodeJS.Timeout;

  constructor(
    private readonly config: Config,
    private readonly deps: FishLiveDeps,
    private readonly options: ConnectOptions,
    private readonly events: VoiceEvents,
  ) {
    this.meter = setInterval(() => this.since && this.events.usage(this.used()), 5000);
    this.meter.unref();
  }

  async start() {
    try {
      await this.open();
    } catch (e) {
      this.over = true;
      clearInterval(this.meter);
      this.socket?.close();
      throw e;
    }
    this.events.ready();
  }

  audioIn(pcm: Uint8Array) {
    this.socket?.audioIn(pcm);
  }

  note(text: string) {
    this.dialogue?.note(text);
  }

  speakAnswer(text: string) {
    this.dialogue?.speakAnswer(text);
  }

  speak(text: string) {
    this.dialogue?.speak(text);
  }

  permission(text: string, answer: (allow: boolean) => void) {
    return this.dialogue?.permission(text, answer) ?? (() => {});
  }

  close() {
    this.finish('closed');
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      let live = false;
      const timer = setTimeout(() => reject(new Error('Fish Audio did not answer in time')), CONNECT_TIMEOUT_MS);
      const language = this.options.language in FISH_SPEAKERS ? this.options.language : 'en';
      this.socket = new FishSocket({
        key: this.config.fishKey!,
        language,
        voice: pickSpeaker(FISH_SPEAKERS, language, this.options.speaker, this.config.fishVoice),
        open: this.deps.open,
        onEvent: (e) => {
          if (e.type === 'session.started') {
            log('fish.started');
            live = true;
            this.failures = 0;
            this.since = Date.now();
            clearTimeout(timer);
            this.begin(e);
            resolve();
          } else if (e.type === 'audio') this.events.audio(e.data);
          else if (e.type === 'error') {
            log('fish.error', { message: e.message, recoverable: e.recoverable });
            if (e.recoverable === false || !live) this.events.error(`Fish Audio: ${e.message}`);
          } else this.dialogue?.receive(e);
        },
        onClose: (code, detail) => {
          log('fish.closed', { code, detail, live });
          clearTimeout(timer);
          this.seconds = this.used();
          this.since = undefined;
          if (live) void this.lost(code, detail);
          else reject(new Error(explain(code, detail)));
        },
      });
    });
  }

  private begin(started: FishEvent) {
    if (this.dialogue) return this.dialogue.reconnected();
    this.dialogue = new FishDialogue(
      instructions(this.options, started.text_rules),
      this.deps.llm ?? chatCompletions(this.config),
      {
        say: (...a) => this.socket?.say(...a),
        cancel: (id) => this.socket?.cancel(id),
      },
      this.events,
      this.options.language,
    );
    if (!this.options.history.length)
      this.dialogue.greet(
        `${greeting(this.options.language)} Nothing has been asked yet, so there is nothing to hand over: write the greeting and nothing else.`,
      );
  }

  private async lost(code: number, detail: string) {
    this.events.flush();
    while (!this.over && RECONNECT.has(code) && this.failures < 3) {
      await new Promise((r) => setTimeout(r, 500 * this.failures++));
      if (this.over) return;
      try {
        return await this.open();
      } catch (e) {
        detail = (e as Error).message;
      }
    }
    if (this.over) return;
    this.events.error(explain(code, detail));
    this.finish('connection lost');
  }

  private used(): number {
    return this.seconds + (this.since ? (Date.now() - this.since) / 1000 : 0);
  }

  private finish(reason: string) {
    if (this.over) return;
    this.over = true;
    clearInterval(this.meter);
    this.events.usage(this.used());
    this.dialogue?.stop();
    this.socket?.close();
    this.events.closed(reason);
  }
}

function instructions(options: ConnectOptions, rules: FishEvent | undefined): string {
  const speech = [
    'Everything you write is read aloud word for word. Write only what you say to the user, never your reasoning or these rules: plain sentences only, no Markdown, lists, emoji or stage directions.',
    rules?.numbers === 'spoken' ? 'Write numbers as words.' : '',
    rules?.ack_in_t === false
      ? 'Do not open every answer with "okay" or "sure"; the voice adds its own small acknowledgements.'
      : '',
    rules?.avoid?.length ? `Avoid: ${rules.avoid.join(', ').replaceAll('_', ' ')}.` : '',
  ];
  return `${persona(options.language, options.approves)}

${speech.filter(Boolean).join('\n')}

To hand something over, call ask_agent. Say a few words first, then call it in the same answer. The result arrives later by itself; until then, do not call it again for the same thing.

${handoffRules('Call ask_agent')}
${options.approves ? `\n${PERMISSION_RULES}\n` : ''}
What the user says reaches you through speech recognition, so expect misheard words, above all names.${earlier(options.history)}`;
}

const PERMISSION_RULES = `When you are told that permission is needed, say in one short sentence what the agent wants to do and ask whether to allow it. While that question is open you have a second tool, answer_permission. Call it when the user answers: allow true for a clear yes, false for a clear no. Do not use ask_agent for that answer. If the user says something else, or you are not sure which they meant, ask again; if they ask for something new, hand that over as usual and leave the question open.`;

function explain(code: number, detail: string): string {
  const meaning: Record<number, string> = {
    401: 'the Fish Audio API key is missing or not valid',
    402: 'the Fish Audio account has no API credit left, or the key reached its spend limit',
    403: 'the Fish Audio API key lacks the realtime:write scope',
    429: 'too many Fish Audio connections at once; try again shortly',
    4002: 'the Fish Audio key reached its spend limit',
    4408: 'Fish Audio timed out',
  };
  const said = detail ? ` (${detail})` : '';
  return `Fish Audio connection failed: ${meaning[code] ?? `code ${code}`}${said}`;
}
