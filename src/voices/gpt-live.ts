import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { Config } from '../config.js';
import { log } from '../log.js';
import { earlier, greeting, handoffRules, paceRule, persona } from '../prompt.js';
import { reason, splitForSpeech } from '../text.js';
import { GPT_LIVE_SPEAKERS, pickSpeaker } from './speakers.js';
import type { ConnectOptions, Voice, VoiceEvents, VoiceSession } from './types.js';

const API = 'https://api.openai.com/v1/live/sessions';
const WS_API = 'wss://api.openai.com/v1/live/sessions';

/** A delegation arrives before the transcript of the words that caused it. Wait this long for it. */
const TRANSCRIPT_LAG_MS = 400;
/** But when delegations keep coming, hand over after this long at the latest. */
const MAX_WAIT_MS = 3000;
const ATTACH_TRIES = 3;

export interface GptLiveDeps {
  fetch: typeof fetch;
  openSocket(url: string, headers: Record<string, string>): WebSocket;
}

const realDeps: GptLiveDeps = {
  fetch: (...a) => fetch(...a),
  openSocket: (url, headers) => new WebSocket(url, { headers }),
};

/**
 * OpenAI GPT-Live with client delegation. Audio goes straight between the browser and OpenAI over
 * WebRTC; this process attaches to the same session by WebSocket to see transcripts and
 * delegations and to send results. The API key therefore never reaches the browser.
 */
export function gptLive(config: Config, deps: GptLiveDeps = realDeps): Voice {
  return {
    id: 'gpt-live',
    label: 'GPT-Live',
    transport: 'webrtc',
    pace: true,
    speakers: GPT_LIVE_SPEAKERS,
    unavailable: () => (config.openaiKey ? null : 'needs an OpenAI API key'),
    connect: (options, events) => connect(config, deps, options, events),
  };
}

async function connect(
  config: Config,
  deps: GptLiveDeps,
  options: ConnectOptions,
  events: VoiceEvents,
): Promise<VoiceSession> {
  const voice = pickSpeaker(GPT_LIVE_SPEAKERS, options.language, options.speaker, config.gptLiveVoice);
  const res = await deps.fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.openaiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: {
        model: config.gptLiveModel,
        instructions: instructions(options),
        // Coming back to a conversation, the voice carries on where it stopped instead.
        ...(options.history.length
          ? {}
          : {
              input: [
                {
                  type: 'message',
                  role: 'developer',
                  content: [{ type: 'input_text', text: greeting(options.language) }],
                },
              ],
            }),
        delegation: { type: 'client' },
        ...(voice ? { audio: { output: { voice } } } : {}),
      },
      transport: { type: 'webrtc', sdp: options.sdp },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  log('gpt-live.create', { status: res.status, model: config.gptLiveModel, voice, greeting: !options.history.length });
  if (!res.ok) throw new Error(`OpenAI refused the session (HTTP ${res.status}): ${await reason(res)}`);
  const created = (await res.json()) as { session: { id: string }; transport: { sdp: string } };
  return new GptLiveSession(config.openaiKey!, deps, created.session.id, created.transport.sdp, events);
}

class GptLiveSession implements VoiceSession {
  private ws?: WebSocket;
  private readonly unsent: string[] = [];
  private readonly seen = new Set<string>();
  private readonly delegations = new Set<string>();
  /** Delegations received but not yet raised as a task. */
  private pending: { id: string; at: number }[] = [];
  private timer?: NodeJS.Timeout;
  private attempts = 0;
  private started = false;
  private closing = false;
  private over = false;

  constructor(
    private readonly key: string,
    private readonly deps: GptLiveDeps,
    private readonly id: string,
    readonly answer: string,
    private readonly events: VoiceEvents,
  ) {
    this.attach();
  }

  note(text: string, taskId?: string) {
    this.append('session.thinking.append', text, taskId);
  }

  /** Adds to the system instructions; OpenAI's way to change how the voice behaves and speaks mid-call. */
  instruct(text: string) {
    this.append('session.instructions.append', text);
  }

  speak(text: string, taskId?: string) {
    this.append('session.commentary.append', text, taskId);
  }

  close() {
    if (this.over) return;
    this.closing = true;
    this.send({ type: 'session.close' });
    // OpenAI answers with session.closed; do not wait for it forever.
    setTimeout(() => this.finish('closed'), 3000).unref();
  }

  private append(type: string, text: string, taskId?: string) {
    const delegation_id = taskId && this.delegations.has(taskId) ? taskId : null;
    for (const content of splitForSpeech(text)) this.send({ type, delegation_id, content });
  }

  private send(event: Record<string, unknown>) {
    if (this.over) return;
    const data = JSON.stringify({ event_id: `t2a_${randomUUID()}`, ...event });
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else this.unsent.push(data);
  }

  private attach() {
    this.attempts++;
    const ws = this.deps.openSocket(`${WS_API}/${encodeURIComponent(this.id)}/attach`, {
      Authorization: `Bearer ${this.key}`,
    });
    this.ws = ws;
    ws.on('open', () => {
      log('gpt-live.attached', { attempt: this.attempts });
      for (const data of this.unsent.splice(0)) ws.send(data);
      this.ready();
    });
    ws.on('message', (raw) => this.receive(String(raw)));
    ws.on('error', (e) => {
      log('gpt-live.socket_error', { message: e.message, attempt: this.attempts });
      if (this.attempts >= ATTACH_TRIES) this.events.error(`Lost the link to GPT-Live: ${e.message}`);
    });
    ws.on('close', (code) => {
      log('gpt-live.socket_closed', { code, over: this.over });
      if (this.over) return;
      if (this.attempts >= ATTACH_TRIES) return this.finish('connection lost');
      setTimeout(() => !this.over && this.attach(), 300 * this.attempts).unref();
    });
  }

  private ready() {
    if (this.started) return;
    this.started = true;
    this.events.ready();
  }

  private receive(raw: string) {
    const e = JSON.parse(raw);
    // Attaching replays the last three seconds, so the same event can arrive twice.
    if (e.event_id) {
      if (this.seen.has(e.event_id)) return;
      this.seen.add(e.event_id);
    }
    this.attempts = 0;
    this.count(e);
    switch (e.type) {
      case 'session.input_transcript.delta':
        return this.events.transcript('user', e.delta ?? '');
      case 'session.output_transcript.delta':
        return this.events.transcript('assistant', e.delta ?? '');
      case 'session.delegation.created':
        if (e.delegation?.target === 'client') this.delegated(e.delegation.id);
        return;
      case 'session.usage.updated':
        return this.events.usage(e.usage?.seconds ?? 0);
      case 'error':
        return this.events.error(e.error?.message ?? 'GPT-Live reported an error');
      case 'session.closed':
        if (e.usage?.seconds) this.events.usage(e.usage.seconds);
        return this.finish(e.reason === 'close_requested' ? 'closed' : (e.reason ?? 'closed'));
    }
  }

  /**
   * One spoken request can raise several delegations. Those that arrive while the transcript is
   * still catching up become one task, answered through the last of them.
   */
  private delegated(id: string) {
    this.delegations.add(id);
    const now = Date.now();
    this.pending.push({ id, at: now });
    clearTimeout(this.timer);
    const latest = this.pending[0]!.at + MAX_WAIT_MS;
    this.timer = setTimeout(() => this.raise(), Math.max(0, Math.min(now + TRANSCRIPT_LAG_MS, latest) - now));
  }

  private raise() {
    const ids = this.pending.map((p) => p.id);
    this.pending = [];
    const id = ids.pop();
    if (!id || this.over) return;
    for (const other of ids) this.note('This is being handled together with the request after it.', other);
    this.events.task(id);
  }

  /** Which events came, and how often: enough to see how far a call got. */
  private readonly events_seen: Record<string, number> = {};
  private count(e: { type?: string; error?: { message?: string; code?: string } }) {
    const type = String(e.type);
    if (!this.events_seen[type])
      log('gpt-live.event', { type, ...(e.error ? { error: e.error.message, code: e.error.code } : {}) });
    this.events_seen[type] = (this.events_seen[type] ?? 0) + 1;
  }

  private finish(why: string) {
    if (this.over) return;
    this.over = true;
    // Hanging up closes the browser's side first, which OpenAI reports as a lost connection.
    if (this.closing) why = 'closed';
    log('gpt-live.finished', { why, events: this.events_seen });
    clearTimeout(this.timer);
    this.ws?.close();
    this.events.closed(why);
  }
}

function instructions({ language, history, pace }: ConnectOptions): string {
  return `${persona(language)}

Backchannel policy: Use moderate backchannels. Acknowledge naturally without competing with the main response.

Interruption policy: Stop speaking when the user interrupts. Listen to what they say.

Delegation policy:
Backend tools:
- Coding agent: answers any question and does any task. It reads and edits files, runs commands, searches the web, and remembers the whole terminal session.

${handoffRules('Delegate to the backend')}

While the backend works, acknowledge in a few words and then stay quiet, or keep chatting if the user does.${paceRule(pace)}${earlier(history)}`;
}
