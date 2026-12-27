import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { Config } from '../config.js';
import { log } from '../log.js';
import { earlier, greeting, handoffRules, paceRule, persona } from '../prompt.js';
import { reason, splitForSpeech } from '../text.js';
import { GPT_LIVE_SPEAKERS, pickSpeaker } from './speakers.js';
import { type ConnectOptions, SAMPLE_RATE, type Voice, type VoiceEvents, type VoiceSession } from './types.js';

const API = 'https://api.openai.com/v1/live/sessions';
const WS_API = 'wss://api.openai.com/v1/live/sessions';

/** A delegation arrives before the transcript of the words that caused it. Wait this long for it. */
const TRANSCRIPT_LAG_MS = 400;
/** But when delegations keep coming, hand over after this long at the latest. */
const MAX_WAIT_MS = 3000;
const ATTACH_TRIES = 3;
const START_TIMEOUT_MS = 15_000;

/** Microphone audio goes out this often. OpenAI wants a steady stream, silence included. */
const MIC_TICK_MS = 40;
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000;
/**
 * This much loud input while the voice is talking is the user talking over it. A cough, a door or
 * a passing car is shorter.
 */
const BARGE_MS = 400;
/** A pause this long between loud chunks starts the count again, and ends the talking over. */
const BARGE_GAP_MS = 300;
/** Mean amplitude of 16-bit samples above which a chunk counts as speech, in a quiet room. */
const LOUD = 500;
/** In a noisy place, speech is this many times louder than the noise that is always there. */
const OVER_NOISE = 3;
/** How fast the measure of that noise follows a chunk: slowly up, so that speech does not raise it, and faster down. */
const NOISE_UP = 0.005;
const NOISE_DOWN = 0.2;
/**
 * After a cut, what OpenAI still sends of the old sentence is dropped for this long at most: noise
 * that does not stop must not silence the voice.
 */
const CUT_MAX_MS = 1500;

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

/**
 * The same voice where there is no browser, as in a Discord call: audio passes through this process
 * on OpenAI's WebSocket transport, which also carries the transcripts and delegations.
 */
export function gptLiveDirect(config: Config, deps: GptLiveDeps = realDeps): Voice {
  return {
    ...gptLive(config, deps),
    transport: 'pcm',
    connect: (options, events) => connectDirect(config, deps, options, events),
  };
}

/** What both transports tell OpenAI about the session. */
function sessionOf(config: Config, options: ConnectOptions) {
  const voice = pickSpeaker(GPT_LIVE_SPEAKERS, options.language, options.speaker, config.gptLiveVoice);
  return {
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
  };
}

async function connect(
  config: Config,
  deps: GptLiveDeps,
  options: ConnectOptions,
  events: VoiceEvents,
): Promise<VoiceSession> {
  const session = sessionOf(config, options);
  const res = await deps.fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.openaiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, transport: { type: 'webrtc', sdp: options.sdp } }),
    signal: AbortSignal.timeout(30_000),
  });
  log('gpt-live.create', {
    status: res.status,
    model: session.model,
    voice: session.audio?.output.voice,
    greeting: !options.history.length,
  });
  if (!res.ok) throw new Error(`OpenAI refused the session (HTTP ${res.status}): ${await reason(res)}`);
  const created = (await res.json()) as { session: { id: string }; transport: { sdp: string } };
  return new GptLiveSession(config.openaiKey!, deps, events, { id: created.session.id, answer: created.transport.sdp });
}

async function connectDirect(
  config: Config,
  deps: GptLiveDeps,
  options: ConnectOptions,
  events: VoiceEvents,
): Promise<VoiceSession> {
  const session = sessionOf(config, options);
  log('gpt-live.start', {
    model: session.model,
    voice: session.audio?.output.voice,
    greeting: !options.history.length,
  });
  const live = new GptLiveSession(
    config.openaiKey!,
    deps,
    events,
    { start: { ...session, audio: { ...session.audio, format: { type: 'audio/pcm', rate: SAMPLE_RATE } } } },
    config.bargeIn,
  );
  await live.up;
  return live;
}

/** How this process is linked to the session: beside a WebRTC call, or as the call itself. */
type Link = { id: string; answer: string } | { start: Record<string, unknown> };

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
  /** Whether events can be sent: the sideband is open, or OpenAI has started the session. */
  private live = false;
  /** `webrtc` transport only: the SDP answer for the browser. */
  readonly answer?: string;
  /** Settles when the session can be used. Never rejects beside a WebRTC call, which is up already. */
  readonly up: Promise<void>;
  private settle?: (failed?: Error) => void;

  /** Microphone audio that has not been sent yet. */
  private mic: Buffer[] = [];
  private pacer?: NodeJS.Timeout;
  /** How much loud input came without a pause, and when the last of it did. */
  private loudMs = 0;
  private loudAt = 0;
  /** When what was handed on for playback will have been heard, at the latest. */
  private playingUntil = 0;
  /** The user talked over the voice and has not paused since: what still comes belongs to what was cut. */
  private cut = false;
  private cutAt = 0;
  private droppedMs = 0;
  /** How loud the place is when nobody talks. */
  private noise = 0;

  constructor(
    private readonly key: string,
    private readonly deps: GptLiveDeps,
    private readonly events: VoiceEvents,
    link: Link,
    /** Whether talking over the voice drops what is queued here. Off, the voice finishes what it has. */
    private readonly bargeIn = true,
  ) {
    if ('start' in link) {
      this.up = new Promise((resolve, reject) => {
        this.settle = (failed) => {
          this.settle = undefined;
          clearTimeout(timer);
          if (!failed) return resolve();
          // Nothing was started for the caller, so there is nothing to report as closed.
          this.over = true;
          this.ws?.close();
          reject(failed);
        };
        const timer = setTimeout(() => this.settle?.(new Error('GPT-Live did not answer in time')), START_TIMEOUT_MS);
      });
      this.begin(link.start);
    } else {
      this.answer = link.answer;
      this.up = Promise.resolve();
      this.attach(link.id);
    }
  }

  /** `pcm` transport only: 24 kHz mono s16le from the microphone. */
  audioIn(pcm: Uint8Array) {
    if (!this.pacer || this.over) return;
    this.mic.push(Buffer.from(pcm));
    const now = Date.now();
    if (now - this.loudAt > BARGE_GAP_MS) this.loudMs = 0;
    const level = amplitude(pcm);
    this.noise += (level - this.noise) * (level < this.noise ? NOISE_DOWN : NOISE_UP);
    if (level < Math.max(LOUD, this.noise * OVER_NOISE)) return;
    this.loudAt = now;
    this.loudMs += pcm.length / BYTES_PER_MS;
    // OpenAI stops talking by itself, but says nothing about it: what is queued here would play on.
    if (this.bargeIn && this.loudMs >= BARGE_MS && now < this.playingUntil) {
      // Why the voice broke off, for when it did so wrongly. Levels only, never sound.
      log('gpt-live.cut', {
        level: Math.round(level),
        noise: Math.round(this.noise),
        unplayed_ms: Math.round(this.playingUntil - now),
      });
      this.playingUntil = 0;
      this.cut = true;
      this.cutAt = now;
      this.droppedMs = 0;
      this.events.flush();
    }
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
    if (this.live && this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else this.unsent.push(data);
  }

  /** The call itself: this socket carries the audio as well, and cannot be opened a second time. */
  private begin(session: Record<string, unknown>) {
    const ws = this.deps.openSocket(WS_API, { Authorization: `Bearer ${this.key}` });
    this.ws = ws;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'session.start', event_id: `t2a_${randomUUID()}`, session })));
    ws.on('message', (raw) => this.receive(String(raw)));
    ws.on('error', (e) => {
      log('gpt-live.socket_error', { message: e.message });
      if (this.settle) this.settle(new Error(`Could not reach GPT-Live: ${e.message}`));
      else if (!this.over) this.events.error(`Lost the link to GPT-Live: ${e.message}`);
    });
    ws.on('close', (code) => {
      log('gpt-live.socket_closed', { code, over: this.over });
      if (this.settle) this.settle(new Error(`GPT-Live closed the connection (code ${code})`));
      else this.finish('connection lost');
    });
  }

  private begun() {
    if (this.live || this.over) return;
    log('gpt-live.started');
    this.live = true;
    for (const data of this.unsent.splice(0)) this.ws?.send(data);
    this.pacer = setInterval(() => this.sendMic(), MIC_TICK_MS);
    this.pacer.unref();
    this.settle?.();
    this.ready();
  }

  /** What came from the microphone since the last tick, or as much silence: Discord sends nothing while nobody talks. */
  private sendMic() {
    let audio = this.mic.length ? Buffer.concat(this.mic) : Buffer.alloc(MIC_TICK_MS * BYTES_PER_MS);
    this.mic = [];
    if (audio.length % 2) {
      this.mic.push(audio.subarray(audio.length - 1));
      audio = audio.subarray(0, audio.length - 1);
    }
    if (audio.length && this.ws?.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ type: 'session.input_audio.append', audio: audio.toString('base64') }));
  }

  private heard(delta: string) {
    const pcm = Buffer.from(delta, 'base64');
    const now = Date.now();
    if (this.cut) {
      if (now - this.loudAt <= BARGE_GAP_MS && now - this.cutAt < CUT_MAX_MS) {
        this.droppedMs += pcm.length / BYTES_PER_MS;
        return;
      }
      this.cut = false;
      log('gpt-live.cut_over', { after_ms: now - this.cutAt, dropped_ms: Math.round(this.droppedMs) });
    }
    this.playingUntil = Math.max(now, this.playingUntil) + pcm.length / BYTES_PER_MS;
    this.events.audio(pcm);
  }

  private attach(id: string) {
    this.attempts++;
    const ws = this.deps.openSocket(`${WS_API}/${encodeURIComponent(id)}/attach`, {
      Authorization: `Bearer ${this.key}`,
    });
    this.ws = ws;
    ws.on('open', () => {
      log('gpt-live.attached', { attempt: this.attempts });
      this.live = true;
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
      this.live = false;
      setTimeout(() => !this.over && this.attach(id), 300 * this.attempts).unref();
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
      case 'session.started':
        return this.begun();
      case 'session.output_audio.delta':
        return this.heard(e.delta ?? '');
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
        if (this.settle)
          return this.settle(new Error(`OpenAI refused the session: ${e.error?.message ?? 'no reason given'}`));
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
    clearInterval(this.pacer);
    this.ws?.close();
    this.events.closed(why);
  }
}

/** How loud a chunk of 16-bit samples is: their mean amplitude. */
function amplitude(pcm: Uint8Array): number {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length - (pcm.length % 2));
  if (!data.length) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i += 2) sum += Math.abs(data.readInt16LE(i));
  return sum / (data.length / 2);
}

/**
 * Away from the terminal the prompts come as buttons. This voice has no way to pass on a spoken
 * yes, so it must not take one.
 */
const BUTTONS =
  'The user is away from the terminal. When Claude Code needs permission you are told what for: say it in one short sentence, and that they answer with the Allow and Deny buttons in the chat, or by writing yes or no there, instead of in Claude Code. A spoken yes approves nothing.';

function instructions({ language, history, pace, approves }: ConnectOptions): string {
  return `${persona(language)}${approves ? `\n\n${BUTTONS}` : ''}

Backchannel policy: Use moderate backchannels. Acknowledge naturally without competing with the main response.

Interruption policy: Stop speaking when the user interrupts. Listen to what they say.

Delegation policy:
Backend tools:
- Coding agent: answers any question and does any task. It reads and edits files, runs commands, searches the web, and remembers the whole terminal session.

${handoffRules('Delegate to the backend')}

While the backend works, acknowledge in a few words and then stay quiet, or keep chatting if the user does.${paceRule(pace)}${earlier(history)}`;
}
