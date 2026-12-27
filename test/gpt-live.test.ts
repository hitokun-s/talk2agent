import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { estimateTokens, splitForSpeech } from '../src/text.js';
import { gptLive } from '../src/voices/gpt-live.js';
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
