import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { estimateTokens, splitForSpeech } from '../src/text.js';
import { gptLive, gptLiveDirect } from '../src/voices/gpt-live.js';
import type { VoiceEvents } from '../src/voices/types.js';

class FakeSocket extends EventEmitter {
  readyState = 0;
  sent: any[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  receive(e: object) {
    this.emit('message', JSON.stringify(e));
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

async function connect(
  language = 'en',
  history: { role: 'user' | 'assistant'; text: string }[] = [],
  pace?: 'slow' | 'normal' | 'fast' | 'faster',
) {
  const sockets: FakeSocket[] = [];
  const bodies: any[] = [];
  const headers: any[] = [];
  const voice = gptLive(loadConfig({ OPENAI_API_KEY: 'sk-test' }), {
    fetch: (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json(
        { session: { id: 'live_1' }, transport: { type: 'webrtc', sdp: 'ANSWER' } },
        { status: 201 },
      );
    }) as typeof fetch,
    openSocket: (url, h) => {
      headers.push([url, h]);
      const s = new FakeSocket();
      sockets.push(s);
      return s as any;
    },
  });
  const events = {
    ready: vi.fn(),
    transcript: vi.fn(),
    task: vi.fn(),
    usage: vi.fn(),
    error: vi.fn(),
    closed: vi.fn(),
    audio: vi.fn(),
    flush: vi.fn(),
  } satisfies VoiceEvents;
  const session = await voice.connect({ language, history, pace, sdp: 'OFFER' }, events);
  return { session, events, sockets, bodies, headers };
}

const delegation = (id: string) => ({
  type: 'session.delegation.created',
  event_id: `e_${id}`,
  delegation: { id, type: 'delegation', target: 'client' },
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('GPT-Live', () => {
  it('creates a gpt-live-1.1 session with client delegation', async () => {
    const { session, bodies, headers } = await connect('ja');
    expect(session.answer).toBe('ANSWER');
    expect(bodies[0]).toMatchObject({
      session: { model: 'gpt-live-1.1', delegation: { type: 'client' }, audio: { output: { voice: 'harema' } } },
      transport: { type: 'webrtc', sdp: 'OFFER' },
    });
    expect(bodies[0].session.instructions).toContain('Speak Japanese');
    expect(headers[0][0]).toBe('wss://api.openai.com/v1/live/sessions/live_1/attach');
  });

  it('asks for a greeting on a new call, but not when the user comes back', async () => {
    const fresh = await connect('ja');
    expect(fresh.bodies[0].session.input).toEqual([
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: expect.stringMatching(/Greet the user now in Japanese/) }],
      },
    ]);
    const back = await connect('ja', [{ role: 'user', text: 'テストを流して' }]);
    expect(back.bodies[0].session.input).toBeUndefined();
    expect(back.bodies[0].session.instructions).toContain('without greeting them again');
  });

  it('sets the speaking pace in the prompt, and changes it mid-call by an added instruction', async () => {
    const normal = await connect('ja');
    expect(normal.bodies[0].session.instructions).not.toContain('Speaking pace');
    const fast = await connect('ja', [], 'fast');
    expect(fast.bodies[0].session.instructions).toMatch(/Speaking pace: Speak efficiently and quickly/);
    fast.sockets[0]!.open();
    fast.session.instruct!('From now on: slower.');
    expect(fast.sockets[0]!.sent.at(-1)).toMatchObject({
      type: 'session.instructions.append',
      delegation_id: null,
      content: 'From now on: slower.',
    });
  });

  it('merges delegations that arrive together and answers through the last', async () => {
    const { session, events, sockets } = await connect();
    const ws = sockets[0]!;
    ws.open();
    ws.receive(delegation('d1'));
    ws.receive({ type: 'session.input_transcript.delta', event_id: 't1', delta: 'and the docs' });
    ws.receive(delegation('d2'));
    ws.receive(delegation('d2')); // replayed
    await wait(600);
    expect(events.task.mock.calls).toEqual([['d2']]);
    session.speak('Done', 'd2');
    expect(ws.sent.find((e) => e.delegation_id === 'd1').type).toBe('session.thinking.append');
    expect(ws.sent.at(-1)).toMatchObject({ type: 'session.commentary.append', delegation_id: 'd2', content: 'Done' });
  });

  it('never sends an id that GPT-Live does not know', async () => {
    const { session, sockets } = await connect();
    sockets[0]!.open();
    session.speak('Hello', 'typed_1');
    expect(sockets[0]!.sent.at(-1).delegation_id).toBeNull();
  });

  it('reattaches after a drop and sends what was held back', async () => {
    const { session, events, sockets } = await connect();
    sockets[0]!.open();
    sockets[0]!.close();
    session.speak('Result');
    await wait(400);
    sockets[1]!.open();
    expect(sockets[1]!.sent[0]).toMatchObject({ content: 'Result' });
    expect(events.ready).toHaveBeenCalledTimes(1);
    expect(events.closed).not.toHaveBeenCalled();
  });

  it('hangs up and reports the billed time', async () => {
    const { session, events, sockets } = await connect();
    sockets[0]!.open();
    session.close();
    expect(sockets[0]!.sent.at(-1).type).toBe('session.close');
    sockets[0]!.receive({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 42 } });
    expect(events.usage).toHaveBeenLastCalledWith(42);
    expect(events.closed.mock.calls).toEqual([['closed']]);
  });
});

/** Without a browser: the socket is the call. */
function direct(
  options: { language?: string; history?: { role: 'user' | 'assistant'; text: string }[] } = {},
  env: Record<string, string> = {},
) {
  const sockets: FakeSocket[] = [];
  const opened: [string, Record<string, string>][] = [];
  const voice = gptLiveDirect(loadConfig({ OPENAI_API_KEY: 'sk-test', ...env }), {
    fetch: (async () => {
      throw new Error('no HTTP request is made on this transport');
    }) as typeof fetch,
    openSocket: (url, h) => {
      opened.push([url, h]);
      const s = new FakeSocket();
      sockets.push(s);
      return s as any;
    },
  });
  const events = {
    ready: vi.fn(),
    transcript: vi.fn(),
    task: vi.fn(),
    usage: vi.fn(),
    error: vi.fn(),
    closed: vi.fn(),
    audio: vi.fn(),
    flush: vi.fn(),
  } satisfies VoiceEvents;
  const connecting = voice.connect(
    { language: options.language ?? 'en', history: options.history ?? [], approves: true },
    events,
  );
  const ws = sockets[0]!;
  ws.open();
  const start = async () => {
    ws.receive({ type: 'session.started', event_id: 's1', session: { id: 'live_1' } });
    return await connecting;
  };
  return { voice, events, ws, opened, connecting, start };
}

/** 24 kHz mono s16le, every sample at `level`. */
const tone = (ms: number, level: number) => {
  const pcm = Buffer.alloc(ms * 48);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(level, i);
  return pcm;
};
const appended = (ws: FakeSocket) => ws.sent.filter((e) => e.type === 'session.input_audio.append');

describe('GPT-Live without a browser', () => {
  afterEach(() => vi.useRealTimers());

  it('starts the session on the socket that carries the audio', async () => {
    const { voice, events, ws, opened, start } = direct({ language: 'ja' });
    expect(voice).toMatchObject({ id: 'gpt-live', transport: 'pcm' });
    expect(opened).toEqual([['wss://api.openai.com/v1/live/sessions', { Authorization: 'Bearer sk-test' }]]);
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0]).toMatchObject({
      type: 'session.start',
      session: {
        model: 'gpt-live-1.1',
        delegation: { type: 'client' },
        audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'harema' } },
        input: [{ type: 'message', role: 'developer' }],
      },
    });
    expect(ws.sent[0].session.instructions).toContain('Allow and Deny buttons');
    expect(events.ready).not.toHaveBeenCalled();
    const session = await start();
    expect(session.answer).toBeUndefined();
    expect(events.ready).toHaveBeenCalledTimes(1);
  });

  it('holds back what is said before OpenAI has started the session', async () => {
    const { ws, connecting, start } = direct();
    void connecting.then((s) => s.speak('Result'));
    expect(ws.sent.map((e) => e.type)).toEqual(['session.start']);
    const session = await start();
    session.note('quiet');
    expect(ws.sent.slice(1).map((e) => e.type)).toEqual(['session.commentary.append', 'session.thinking.append']);
  });

  it('fails to connect when OpenAI refuses, and reports nothing as closed', async () => {
    const { events, ws, connecting } = direct();
    ws.receive({ type: 'error', error: { message: 'model not available' } });
    await expect(connecting).rejects.toThrow(/refused the session: model not available/);
    expect(events.closed).not.toHaveBeenCalled();
    expect(ws.readyState).toBe(3);
  });

  it('fails to connect when the socket closes first', async () => {
    const { events, ws, connecting } = direct();
    ws.close();
    await expect(connecting).rejects.toThrow(/closed the connection/);
    expect(events.closed).not.toHaveBeenCalled();
  });

  it('sends the microphone as it comes, and silence while there is none', async () => {
    vi.useFakeTimers();
    const { ws, start } = direct();
    const session = await start();
    vi.advanceTimersByTime(40);
    expect(appended(ws)).toHaveLength(1);
    expect(Buffer.from(appended(ws)[0].audio, 'base64')).toEqual(Buffer.alloc(1920));
    const said = tone(20, 3000);
    session.audioIn!(said.subarray(0, 501)); // an odd cut: samples must stay whole
    session.audioIn!(said.subarray(501));
    vi.advanceTimersByTime(40);
    expect(Buffer.from(appended(ws)[1].audio, 'base64')).toEqual(said);
  });

  it('passes on speech, and drops what is queued when the user talks over it', async () => {
    vi.useFakeTimers();
    const { events, ws, start } = direct();
    const session = await start();
    const speech = tone(2000, 2000);
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a1', delta: speech.toString('base64') });
    expect(events.audio).toHaveBeenCalledTimes(1);
    expect(Buffer.from(events.audio.mock.calls[0]![0])).toEqual(speech);

    session.audioIn!(tone(400, 20)); // hiss is not talking
    // A cough or a door is not talking either: it takes 0.4 seconds.
    for (let i = 0; i < 19; i++) session.audioIn!(tone(20, 3000));
    expect(events.flush).not.toHaveBeenCalled();
    session.audioIn!(tone(20, 3000));
    expect(events.flush).toHaveBeenCalledTimes(1);

    // The rest of the sentence that was cut is not played either.
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a2', delta: speech.toString('base64') });
    expect(events.audio).toHaveBeenCalledTimes(1);
    // Once the user has paused, the voice is heard again, and more talking cuts nothing that is not playing.
    vi.advanceTimersByTime(3000);
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a3', delta: tone(100, 2000).toString('base64') });
    expect(events.audio).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3000);
    for (let i = 0; i < 20; i++) session.audioIn!(tone(20, 3000));
    expect(events.flush).toHaveBeenCalledTimes(1);
  });

  it('does not take the noise of the place for the user talking', async () => {
    vi.useFakeTimers();
    const { events, ws, start } = direct();
    const session = await start();
    // A street: loud all the time. After a few seconds that is what quiet sounds like here.
    for (let i = 0; i < 250; i++) session.audioIn!(tone(20, 1500));
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a1', delta: tone(5000, 2000).toString('base64') });
    for (let i = 0; i < 100; i++) session.audioIn!(tone(20, 1500));
    expect(events.flush).not.toHaveBeenCalled();
    // Speech over it still is.
    for (let i = 0; i < 20; i++) session.audioIn!(tone(20, 9000));
    expect(events.flush).toHaveBeenCalledTimes(1);
  });

  it('plays on after a cut when the noise does not stop', async () => {
    vi.useFakeTimers();
    const { events, ws, start } = direct();
    const session = await start();
    const speech = tone(2000, 2000).toString('base64');
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a1', delta: speech });
    for (let i = 0; i < 20; i++) session.audioIn!(tone(20, 3000));
    expect(events.flush).toHaveBeenCalledTimes(1);
    // Still loud a second later: the old sentence is dropped.
    vi.advanceTimersByTime(1000);
    session.audioIn!(tone(20, 3000));
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a2', delta: speech });
    expect(events.audio).toHaveBeenCalledTimes(1);
    // And still: by now it is the voice's next sentence, and it is heard.
    vi.advanceTimersByTime(600);
    session.audioIn!(tone(20, 3000));
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a3', delta: speech });
    expect(events.audio).toHaveBeenCalledTimes(2);
  });

  it('lets the voice finish when cutting is turned off', async () => {
    vi.useFakeTimers();
    const { events, ws, start } = direct({}, { T2A_BARGE_IN: '0' });
    const session = await start();
    ws.receive({ type: 'session.output_audio.delta', event_id: 'a1', delta: tone(2000, 2000).toString('base64') });
    for (let i = 0; i < 50; i++) session.audioIn!(tone(20, 3000));
    expect(events.flush).not.toHaveBeenCalled();
  });

  it('takes delegations and answers on the same socket', async () => {
    const { events, ws, start } = direct();
    const session = await start();
    ws.receive(delegation('d1'));
    ws.receive({ type: 'session.input_transcript.delta', event_id: 't1', delta: 'run the tests' });
    await wait(600);
    expect(events.task.mock.calls).toEqual([['d1']]);
    expect(events.transcript).toHaveBeenCalledWith('user', 'run the tests');
    session.speak('Done', 'd1');
    expect(ws.sent.at(-1)).toMatchObject({ type: 'session.commentary.append', delegation_id: 'd1', content: 'Done' });
  });

  it('ends the call when the socket drops, because it cannot be opened again', async () => {
    const { events, ws, start } = direct();
    await start();
    ws.close();
    expect(events.closed.mock.calls).toEqual([['connection lost']]);
  });

  it('hangs up and reports the billed time', async () => {
    const { events, ws, start } = direct();
    const session = await start();
    session.close();
    expect(ws.sent.at(-1).type).toBe('session.close');
    ws.receive({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 7 } });
    expect(events.usage).toHaveBeenLastCalledWith(7);
    expect(events.closed.mock.calls).toEqual([['closed']]);
  });
});

describe('splitForSpeech', () => {
  it('keeps every piece under the limit and loses nothing', () => {
    const text = 'テストは全部通りました。'.repeat(80) + 'x'.repeat(3000);
    const parts = splitForSpeech(text);
    expect(parts.every((p) => estimateTokens(p) <= 400)).toBe(true);
    expect(parts.join('')).toBe(text);
  });
});

describe('loadConfig', () => {
  it('opens the page by itself unless Discord is set up or the user said otherwise', () => {
    expect(loadConfig({}).openBrowser).toBe(true);
    expect(loadConfig({ T2A_OPEN_BROWSER: '0' }).openBrowser).toBe(false);
    expect(loadConfig({ T2A_DISCORD_TOKEN: 't' }).openBrowser).toBe(false);
    expect(loadConfig({ T2A_DISCORD_TOKEN: 't', T2A_OPEN_BROWSER: '1' }).openBrowser).toBe(true);
  });
  it('does not send the OpenAI key to another server', () => {
    const c = loadConfig({ OPENAI_API_KEY: 'sk', T2A_LLM_BASE_URL: 'https://example.com/v1/' });
    expect(c).toMatchObject({ llmBaseUrl: 'https://example.com/v1', llmKey: undefined, llmEffort: undefined });
  });
  it('treats options the user skipped as unset', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code passes this text literally
    expect(loadConfig({ T2A_FISH_API_KEY: '${user_config.fish_api_key}' }).fishKey).toBeUndefined();
  });
});
