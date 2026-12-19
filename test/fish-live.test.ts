import type { AddressInfo } from 'node:net';
import { decode, encode } from '@msgpack/msgpack';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { loadConfig } from '../src/config.js';
import { FishDialogue } from '../src/voices/fish-dialogue.js';
import { fishLive } from '../src/voices/fish-live.js';
import type { Llm, ToolCall, Turn } from '../src/voices/llm.js';
import { FISH_SPEAKERS } from '../src/voices/speakers.js';
import type { Line, VoiceEvents, VoiceSession } from '../src/voices/types.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ask = (request: string): ToolCall => ({
  id: 'call_1',
  type: 'function',
  function: { name: 'ask_agent', arguments: JSON.stringify({ request }) },
});

/** Speaks enough of the Duplex protocol to test against, over a real WebSocket. */
class FakeFish {
  server = new WebSocketServer({ port: 0 });
  ws?: WebSocket;
  frames: any[] = [];
  audio = 0;
  connections = 0;
  constructor() {
    this.server.on('connection', (ws) => {
      this.ws = ws;
      this.connections++;
      ws.on('message', (raw) => {
        const m = decode(raw as Buffer) as any;
        if (m.type === 'audio') return void this.audio++;
        this.frames.push(m);
        if (m.type === 'session.start') {
          this.send({
            type: 'session.started',
            session_id: 's',
            audio: {},
            limits: {},
            text_rules: { ack_in_t: false, avoid: ['colon'] },
          });
        }
      });
    });
  }
  send(e: object) {
    this.ws!.send(encode(e));
  }
  /** The spoken replies: id to text so far. */
  get replies() {
    const out: Record<string, { text: string; for?: string; last: boolean }> = {};
    for (const f of this.frames.filter((f) => f.type === 'reply.text')) {
      out[f.reply_id] ??= { text: '', last: false, ...(f.for ? { for: f.for } : {}) };
      const r = out[f.reply_id]!;
      r.text += f.text;
      r.last ||= !!f.last;
    }
    return Object.entries(out).map(([id, r]) => ({ id, ...r }));
  }
}

describe('Fish Audio Live', () => {
  let fish: FakeFish;
  let llm: ReturnType<typeof vi.fn<Llm>>;
  let session: VoiceSession;
  let events: { [K in keyof VoiceEvents]: ReturnType<typeof vi.fn> };

  const script = (...turns: ((t: Turn) => Promise<ToolCall[]> | ToolCall[])[]) => {
    for (const turn of turns) llm.mockImplementationOnce(async (t) => turn(t));
  };
  const say =
    (text: string, calls: ToolCall[] = []) =>
    (t: Turn) => {
      t.onText(text);
      return calls;
    };

  beforeEach(async () => {
    fish = new FakeFish();
    llm = vi.fn<Llm>(async () => []);
    events = {
      ready: vi.fn(),
      transcript: vi.fn(),
      task: vi.fn(),
      usage: vi.fn(),
      error: vi.fn(),
      closed: vi.fn(),
      audio: vi.fn(),
      flush: vi.fn(),
    };
    // Most tests join a conversation that is under way, so that no greeting gets in their way.
    session = await connect([{ role: 'user', text: 'さっきの続き' }]);
  });
  const connect = (history: Line[]) => {
    const port = (fish.server.address() as AddressInfo).port;
    const voice = fishLive(loadConfig({ FISH_AUDIO_API_KEY: 'f', OPENAI_API_KEY: 'o' }), {
      llm,
      open: (_url, headers) => new WebSocket(`ws://127.0.0.1:${port}`, { headers }),
    });
    return voice.connect({ language: 'ja', history }, events as unknown as VoiceEvents);
  };
  afterEach(() => {
    session.close();
    fish.server.close();
  });

  it('starts in the right language and keeps the audio clock running', async () => {
    expect(fish.frames[0]).toMatchObject({ type: 'session.start', language: 'ja', turns: { eager: true } });
    // Without a Japanese voice, Fish reads Japanese with a foreign accent.
    expect(fish.frames[0].voice.reference_id).toBe(FISH_SPEAKERS.ja![0]!.id);
    expect(events.ready).toHaveBeenCalledTimes(1);
    await wait(300);
    expect(fish.audio).toBeGreaterThanOrEqual(12);
    expect(fish.audio).toBeLessThanOrEqual(17);
  });

  it('answers during a pause, and hands work over only once the turn is final', async () => {
    script(say('見てみますね。', [ask('run the tests')]));
    fish.send({ type: 'turn.eager', eager_id: 'e1', turn_id: 't1', text: 'テストを流して' });
    await wait(50);
    expect(fish.replies[0]).toMatchObject({ text: '見てみますね。', for: 'e1', last: false });
    expect(events.task).not.toHaveBeenCalled();
    fish.send({ type: 'turn.committed', turn_id: 't1', kind: 'turn', text: 'テストを流して', approved_eager_id: 'e1' });
    await wait(50);
    expect(events.task.mock.calls).toEqual([['fish_2', 'run the tests']]);
    expect(fish.replies).toHaveLength(1);
    expect(fish.replies[0]!.last).toBe(true);
  });

  it('drops the prepared answer, and its work, when the user goes on talking', async () => {
    script(say('消しますね。', [ask('delete it')]), say('わかりました。'));
    fish.send({ type: 'turn.eager', eager_id: 'e1', turn_id: 't1', text: '消して' });
    await wait(50);
    fish.send({ type: 'turn.resumed', eager_id: 'e1' });
    await wait(50);
    expect(fish.frames.at(-1)).toMatchObject({ type: 'reply.cancel' });
    fish.send({ type: 'turn.committed', turn_id: 't1', kind: 'turn', text: '消して…やっぱりやめて' });
    await wait(50);
    expect(events.task).not.toHaveBeenCalled();
    expect(fish.replies.at(-1)!.text).toBe('わかりました。');
  });

  it('sends an agent answer to Fish verbatim after the user stops, without a second LLM turn', async () => {
    fish.send({ type: 'turn.speech_started', turn_id: 't1' });
    await wait(30);
    session.speakAnswer!('テストは全件成功です。');
    expect(fish.replies).toHaveLength(0);
    fish.send({ type: 'turn.dropped', turn_id: 't1', reason: 'echo' });
    await vi.waitFor(() => expect(fish.replies[0]).toMatchObject({ text: 'テストは全件成功です。', last: true }));
    expect(llm).not.toHaveBeenCalled();
  });

  it('reports a result when nobody is talking, not over the user', async () => {
    script(say('全部通りました。'));
    fish.send({ type: 'turn.speech_started', turn_id: 't1' });
    await wait(30);
    session.speak('All 57 tests pass');
    await wait(50);
    expect(llm).not.toHaveBeenCalled();
    fish.send({ type: 'turn.dropped', turn_id: 't1', reason: 'echo' });
    await wait(50);
    expect(JSON.stringify(llm.mock.calls[0]![0].messages)).toContain('All 57 tests pass');
    expect(llm.mock.calls[0]![0].tools).toBeUndefined();
    expect(fish.replies[0]).toMatchObject({ text: '全部通りました。', last: true });
  });

  it('carries on after a cough, and remembers only what was heard', async () => {
    script(say('一つ目です。二つ目です。'), say('はい。'));
    session.speak('two things');
    await wait(50);
    const id = fish.replies[0]!.id;
    fish.send({ type: 'turn.speech_started', turn_id: 't1' });
    fish.send({ type: 'reply.interrupted', reply_id: id, by: 'caller' });
    fish.send({
      type: 'reply.done',
      reply_id: id,
      status: 'interrupted',
      heard_text: '一つ目です。',
      unheard_text: '二つ目です。',
    });
    await wait(50);
    expect(events.flush).toHaveBeenCalled();
    expect(fish.replies).toHaveLength(1);
    fish.send({ type: 'turn.dropped', turn_id: 't1', reason: 'filler' });
    await wait(50);
    expect(fish.replies[1]).toMatchObject({ text: '二つ目です。', last: true });

    fish.send({ type: 'turn.speech_started', turn_id: 't2' });
    fish.send({
      type: 'reply.done',
      reply_id: fish.replies[1]!.id,
      status: 'interrupted',
      heard_text: '',
      unheard_text: '二つ目です。',
    });
    fish.send({ type: 'turn.committed', turn_id: 't2', kind: 'turn', text: 'もういいよ' });
    await wait(50);
    const history = JSON.stringify(llm.mock.calls[1]![0].messages);
    expect(history).toContain('一つ目です。');
    expect(history).not.toContain('二つ目です。');
  });

  it('acknowledges a handover even when the model says nothing', async () => {
    script(() => [ask('look it up')], say('調べますね。'));
    fish.send({ type: 'turn.committed', turn_id: 't1', kind: 'turn', text: '調べて' });
    await wait(50);
    expect(events.task).toHaveBeenCalledTimes(1);
    expect(fish.replies[0]).toMatchObject({ text: '調べますね。', last: true });
    const second = llm.mock.calls[1]![0].messages;
    const call = second.findIndex((m) => m.tool_calls);
    expect(second[call + 1]!.role).toBe('tool');
  });

  it('does not follow Fish into a language it misheard', async () => {
    script(say('はい。'), say('すみません、もう一度お願いします。'));
    fish.send({ type: 'turn.committed', turn_id: 't1', kind: 'turn', text: 'もしもし', language: 'ja' });
    await wait(50);
    expect(llm.mock.calls[0]![0].messages.at(-1)!.content).toBe('もしもし');
    fish.send({ type: 'turn.committed', turn_id: 't2', kind: 'turn', text: 'Está bom.', language: 'pt' });
    await wait(50);
    expect(llm.mock.calls[1]![0].messages.at(-1)!.content).toMatch(/^Está bom\.\n\[.*Portuguese.*Answer in Japanese/);
    expect(events.transcript).toHaveBeenCalledWith('user', 'Está bom. ');
  });

  it('speaks first on a new call, without handing anything over', async () => {
    session.close();
    fish.frames.length = 0;
    script(say('こんにちは。何をしましょうか。'));
    session = await connect([]);
    await wait(50);
    expect(fish.replies.at(-1)).toMatchObject({ text: 'こんにちは。何をしましょうか。', last: true });
    const turn = llm.mock.calls.at(-1)![0];
    expect(turn.messages.at(-1)).toMatchObject({
      role: 'system',
      content: expect.stringMatching(/Greet the user now in Japanese/),
    });
    expect(turn.tools).toBeUndefined();
    expect(events.task).not.toHaveBeenCalled();
  });

  it('survives a failing model', async () => {
    script(() => Promise.reject(new Error('HTTP 500')), say('大丈夫です。'));
    fish.send({ type: 'turn.committed', turn_id: 't1', kind: 'turn', text: 'もしもし' });
    await wait(50);
    expect(events.error).toHaveBeenCalledWith('HTTP 500');
    fish.send({ type: 'turn.committed', turn_id: 't2', kind: 'turn', text: '大丈夫？' });
    await wait(50);
    expect(fish.replies.at(-1)!.text).toBe('大丈夫です。');
  });

  it('reconnects at the session time limit and keeps the conversation', async () => {
    script(say('はい。'), say('続けましょう。'));
    fish.send({ type: 'turn.committed', turn_id: 't1', kind: 'turn', text: '最初の話' });
    await wait(50);
    fish.ws!.close(4413);
    await wait(200);
    expect(fish.connections).toBe(2);
    expect(events.closed).not.toHaveBeenCalled();
    fish.send({ type: 'turn.committed', turn_id: 't1', kind: 'turn', text: '続きは？' });
    await wait(50);
    expect(JSON.stringify(llm.mock.calls[1]![0].messages)).toContain('最初の話');
  });

  it('explains a close it cannot recover from', async () => {
    fish.ws!.close(4002);
    await wait(50);
    expect(events.error.mock.calls[0]![0]).toMatch(/spend limit/);
    expect(events.closed).toHaveBeenCalledTimes(1);
  });
});

it('releases a spoken answer if Fish never finishes the short acknowledgement', async () => {
  vi.useFakeTimers();
  try {
    const say = vi.fn(),
      cancel = vi.fn(),
      transcript = vi.fn();
    const d = new FishDialogue(
      'test',
      async (t) => {
        t.onText('調べます。');
        return [ask('test')];
      },
      { say, cancel },
      { task: vi.fn(), error: vi.fn(), flush: vi.fn(), transcript },
      'ja',
    );
    d.receive({ type: 'turn.committed', text: '教えて' });
    await vi.advanceTimersByTimeAsync(0);
    d.speakAnswer('全件通りました。');
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(12000);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(say.mock.calls.filter((c) => c[1] === '全件通りました。')).toHaveLength(1);
    expect(transcript).not.toHaveBeenCalledWith('assistant', '全件通りました。');
    d.stop();
  } finally {
    vi.useRealTimers();
  }
});
