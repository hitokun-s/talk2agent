import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Downsampler, Upsampler } from '../src/audio.js';
import { type DiscordEvents, DiscordFront, type DiscordPort, type Post, split, yesNo } from '../src/discord.js';
import { Hub } from '../src/hub.js';
import { describe as describeRequest } from '../src/mcp.js';
import { FishDialogue } from '../src/voices/fish-dialogue.js';
import type { ToolCall, Turn } from '../src/voices/llm.js';
import type { ConnectOptions, Voice, VoiceEvents } from '../src/voices/types.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

function fakeVoice() {
  const state = {
    events: undefined as unknown as VoiceEvents,
    options: undefined as unknown as ConnectOptions,
    heard: 0,
    said: [] as string[],
    asked: [] as { text: string; answer(allow: boolean): void; taken: boolean }[],
    closed: 0,
  };
  const voice: Voice = {
    id: 'fake',
    label: 'Fake',
    transport: 'pcm',
    speakers: {},
    unavailable: () => null,
    async connect(options, events) {
      state.events = events;
      state.options = options;
      events.ready();
      return {
        audioIn: (pcm) => {
          state.heard += pcm.length;
        },
        note: () => {},
        speak: (text) => void state.said.push(text),
        permission(text, answer) {
          const asked = { text, answer, taken: false };
          state.asked.push(asked);
          return () => {
            asked.taken = true;
          };
        },
        close: () => void state.closed++,
      };
    },
  };
  return { voice, state };
}

class FakePort implements DiscordPort {
  on!: DiscordEvents;
  ownerIn: string | null = null;
  joined: string[] = [];
  left = 0;
  played = 0;
  flushed = 0;
  posts: { channel: string | undefined; post: Post }[] = [];
  edits: { message: string; post: Post }[] = [];
  stopped = 0;
  async start(on: DiscordEvents) {
    this.on = on;
    return { bot: 'bot#1', owner: 'me', servers: 1, invite: 'https://invite', reads: true };
  }
  where = () => this.ownerIn;
  async join(channel: string) {
    this.joined.push(channel);
  }
  leave = () => void this.left++;
  play = (pcm: Buffer) => {
    this.played += pcm.length;
  };
  flush = () => void this.flushed++;
  async post(channel: string | undefined, post: Post) {
    this.posts.push({ channel, post });
    return `m${this.posts.length}`;
  }
  async edit(_channel: string | undefined, message: string, post: Post) {
    this.edits.push({ message, post });
  }
  stop = () => void this.stopped++;
}

describe('talking through Discord', () => {
  let hub: Hub;
  let port: FakePort;
  let front: DiscordFront;
  let fake: ReturnType<typeof fakeVoice>;
  const never = () => new AbortController().signal;

  beforeEach(async () => {
    hub = new Hub(600_000);
    port = new FakePort();
    fake = fakeVoice();
    front = new DiscordFront(
      hub,
      port,
      () => fake.voice,
      () => ({ language: 'ja' }),
    );
    await front.start();
  });
  afterEach(() => {
    front.stop();
    hub.close();
  });

  it('joins the owner in a voice channel, carries the audio both ways, and leaves with them', async () => {
    port.on.voice('vc');
    await tick();
    expect(port.joined).toEqual(['vc']);
    expect(hub.connected).toBe(true);
    expect(fake.state.options).toMatchObject({ language: 'ja', approves: true });

    port.on.audio(Buffer.alloc(3840)); // 20 ms at 48 kHz stereo
    expect(fake.state.heard).toBe(960); // 20 ms at 24 kHz mono
    const speech = Buffer.alloc(960, 0x20); // 20 ms at 24 kHz mono, not silent
    const silence = new Uint8Array(960);
    fake.state.events.audio(silence); // the voice sends silence all the time: not worth playing
    expect(port.played).toBe(0);
    fake.state.events.audio(speech);
    expect(port.played).toBe(3840);
    for (let i = 0; i < 50; i++) fake.state.events.audio(silence); // a second of it after speech
    expect(port.played).toBe(3840 * 16); // only the first 300 ms, as the pause it may be
    fake.state.events.audio(speech);
    expect(port.played).toBe(3840 * 17);
    fake.state.events.flush();
    expect(port.flushed).toBe(1);

    port.on.voice('vc'); // muting and unmuting changes nothing
    await tick();
    expect(port.joined).toHaveLength(1);

    port.on.voice(null);
    await tick();
    expect(hub.connected).toBe(false);
    expect(fake.state.closed).toBe(1);
    expect(port.left).toBe(1);
  });

  it('is already in the call when the owner was in a channel before the bot came online', async () => {
    front.stop();
    port = new FakePort();
    port.ownerIn = 'vc';
    front = new DiscordFront(
      hub,
      port,
      () => fake.voice,
      () => ({ language: 'ja' }),
    );
    await front.start();
    await tick();
    expect(port.joined).toEqual(['vc']);
  });

  it('says why when no voice can be used without the page', async () => {
    front.stop();
    port = new FakePort();
    front = new DiscordFront(
      hub,
      port,
      () => 'Fish Audio Live 3 needs a Fish Audio API key',
      () => ({ language: 'en' }),
    );
    await front.start();
    port.on.voice('vc');
    await tick();
    expect(hub.connected).toBe(false);
    expect(port.left).toBe(1);
    expect(port.posts[0]!.post.text).toMatch(/could not start: Fish Audio Live 3 needs/);
  });

  it('takes what the owner writes as a typed request and writes the answer back there', async () => {
    const waiting = hub.next(never());
    port.on.text('rename the file to notes.md', undefined);
    const task = await waiting;
    expect(task).toMatchObject({ source: 'typed', request: 'rename the file to notes.md' });
    hub.reply((task as { id: string }).id, 'Renamed.', 'notes.md');
    await tick();
    expect(port.posts.map((p) => [p.channel, p.post.text])).toEqual([
      [undefined, 'Renamed.'],
      [undefined, '```\nnotes.md\n```'],
    ]);
  });

  it('keeps answers to a talk through the page out of Discord', async () => {
    const waiting = hub.next(never());
    hub.type('from the page');
    hub.reply(((await waiting) as { id: string }).id, 'Done.');
    await tick();
    expect(port.posts).toEqual([]);
  });

  it('tells a writer that nobody is listening in the terminal', async () => {
    port.on.text('hello?', 'dm-less-channel');
    await tick();
    expect(port.posts[0]).toMatchObject({
      channel: 'dm-less-channel',
      post: { text: expect.stringMatching(/t2a:talk/) },
    });
  });

  it('puts a permission prompt to the owner with buttons, and a press answers it', async () => {
    const answer = hub.askPermission('Bash: rm -rf build', 60_000);
    await tick();
    const { post } = port.posts[0]!;
    expect(post.text).toContain('rm -rf build');
    expect(post.buttons?.map((b) => b.id)).toEqual(['allow:approval_1', 'deny:approval_1']);
    port.on.button('deny:approval_1');
    expect(await answer).toBe(false);
    await tick();
    expect(port.edits[0]).toMatchObject({ message: 'm1', post: { text: expect.stringContaining('拒否しました') } });
    expect(port.edits[0]!.post.buttons).toBeUndefined();
  });

  it('takes a written yes for the open question, and anything longer as a request', async () => {
    const answer = hub.askPermission('Edit: src/main.ts', 60_000);
    port.on.text('はい', undefined);
    expect(await answer).toBe(true);
    port.on.text('はい', undefined); // nothing is open now: an ordinary request
    expect(hub.backlog.queued).toBe(1);
  });

  it('asks by voice in a call, and the spoken yes allows it', async () => {
    port.on.voice('vc');
    await tick();
    const answer = hub.askPermission('Bash: git push', 60_000);
    expect(fake.state.asked).toHaveLength(1);
    expect(fake.state.asked[0]!.text).toBe('Bash: git push');
    fake.state.asked[0]!.answer(true);
    expect(await answer).toBe(true);
    await tick();
    expect(port.edits[0]!.post.text).toContain('許可しました');
  });

  it('asks one question at a time by voice, and takes back one that a button answered', async () => {
    port.on.voice('vc');
    await tick();
    const first = hub.askPermission('Bash: one', 60_000);
    const second = hub.askPermission('Bash: two', 60_000);
    expect(fake.state.asked.map((a) => a.text)).toEqual(['Bash: one']);
    port.on.button('allow:approval_1');
    expect(await first).toBe(true);
    expect(fake.state.asked[0]!.taken).toBe(true);
    expect(fake.state.asked.map((a) => a.text)).toEqual(['Bash: one', 'Bash: two']);
    fake.state.asked[1]!.answer(false);
    expect(await second).toBe(false);
  });

  it('leaves the decision to the terminal when nobody answers', async () => {
    vi.useFakeTimers();
    try {
      const answer = hub.askPermission('Bash: ls', 1000);
      vi.advanceTimersByTime(1000);
      expect(await answer).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    await tick();
    expect(port.edits[0]!.post.text).toContain('返事がありません');
  });

  it('hangs up in Discord when the voice gives up, and calls again when the owner writes', async () => {
    port.on.voice('vc');
    await tick();
    port.ownerIn = 'vc';
    hub.stop('idle');
    await tick();
    expect(port.left).toBe(1);
    expect(port.posts.at(-1)!.post.text).toMatch(/無音/);
    port.on.text('まだいる?', 'vc');
    await tick();
    expect(port.joined).toEqual(['vc', 'vc']);
    expect(hub.connected).toBe(true);
  });

  it('calls back by itself when the provider cut the call for its content', async () => {
    port.on.voice('vc');
    await tick();
    fake.state.events.closed('content');
    await tick();
    expect(hub.connected).toBe(true);
    expect(port.left).toBe(0);
  });
});

describe('the page next to a call through Discord', () => {
  // The page hangs up when its tab closes, unless the call is `elsewhere`.
  it('knows a call that is not its own to end', async () => {
    const hub = new Hub(600_000);
    const { voice } = fakeVoice();
    expect(hub.elsewhere).toBe(false);
    await hub.start(voice, { language: 'ja' }, { audio: () => {}, approves: true });
    expect(hub.elsewhere).toBe(true);
    await hub.start(voice, { language: 'ja' }); // the page calls: that one is its own
    expect(hub.elsewhere).toBe(false);
    hub.close();
  });
});

describe('without Discord', () => {
  it('only tells the user to look at the terminal, and decides nothing', async () => {
    const hub = new Hub(600_000);
    const { voice, state } = fakeVoice();
    await hub.start(voice, { language: 'en' });
    expect(state.options.approves).toBe(false);
    expect(await hub.askPermission('Bash: rm -rf /', 60_000)).toBeUndefined();
    expect(state.asked).toEqual([]);
    expect(state.said[0]).toMatch(/cannot grant permission/);
    hub.close();
  });
});

describe('the Fish voice and a permission question', () => {
  const call = (name: string, args: object): ToolCall => ({
    id: `call_${name}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  });

  function dialogue(script: (turn: Turn, n: number) => ToolCall[] | Promise<ToolCall[]>) {
    const turns: Turn[] = [];
    const task = vi.fn();
    const d = new FishDialogue(
      'system',
      async (turn) => {
        turns.push(turn);
        return script(turn, turns.length);
      },
      { say: vi.fn(), cancel: vi.fn() },
      { task, error: vi.fn(), flush: vi.fn(), transcript: vi.fn() },
      'ja',
    );
    return { d, turns, task };
  }
  const tools = (turn: Turn) => (turn.tools ?? []).map((t) => (t as { function: { name: string } }).function.name);

  it('asks, offers the answer tool only while the question is open, and passes on a yes', async () => {
    const { d, turns, task } = dialogue((turn, n) => {
      if (n === 1) {
        turn.onText('ビルドのフォルダを消してもいいですか。');
        return [];
      }
      if (n === 2) return [call('answer_permission', { allow: true })];
      turn.onText('はい、進めます。');
      return [];
    });
    const answer = vi.fn();
    d.permission('Bash: rm -rf build', answer);
    await tick();
    expect(turns[0]!.messages.at(-1)!.content).toContain('rm -rf build');
    expect(tools(turns[0]!)).toEqual([]); // asking is not a moment to hand anything over

    d.receive({
      type: 'reply.done',
      reply_id: 'r-1',
      status: 'completed',
      heard_text: 'ビルドのフォルダを消してもいいですか。',
    });
    d.receive({ type: 'turn.committed', text: 'はい' });
    await tick();
    expect(tools(turns[1]!)).toEqual(['ask_agent', 'answer_permission']);
    expect(answer).toHaveBeenCalledExactlyOnceWith(true);
    expect(task).not.toHaveBeenCalled();

    d.receive({ type: 'reply.done', reply_id: 'r-2', status: 'completed', heard_text: 'はい、進めます。' });
    d.receive({ type: 'turn.committed', text: 'ありがとう' });
    await tick();
    expect(tools(turns.at(-1)!)).toEqual(['ask_agent']);
    d.stop();
  });

  it('does not act on an answer once the question was closed elsewhere', async () => {
    const { d, turns } = dialogue((turn, n) => {
      if (n === 1) {
        turn.onText('許可しますか。');
        return [];
      }
      if (n === 2) return [call('answer_permission', { allow: true })];
      turn.onText('もう済んでいます。');
      return [];
    });
    const answer = vi.fn();
    const close = d.permission('Bash: git push', answer);
    await tick();
    d.receive({ type: 'reply.done', reply_id: 'r-1', status: 'completed', heard_text: '許可しますか。' });
    close();
    d.receive({ type: 'turn.committed', text: 'はい' });
    await tick();
    expect(tools(turns[1]!)).toEqual(['ask_agent']);
    expect(answer).not.toHaveBeenCalled();
    expect(turns[1]!.messages.some((m) => m.content?.includes('question is closed'))).toBe(true);
    d.stop();
  });
});

describe('helpers', () => {
  it('converts between the voices and Discord without losing or inventing time', () => {
    const down = new Downsampler();
    const frame = Buffer.alloc(3840);
    for (let i = 0; i < 960; i++) {
      frame.writeInt16LE(1000, i * 4);
      frame.writeInt16LE(3000, i * 4 + 2);
    }
    const mono = Buffer.concat([down.push(frame.subarray(0, 1001)), down.push(frame.subarray(1001))]);
    expect(mono.length).toBe(960);
    expect(mono.readInt16LE(0)).toBe(2000);
    expect(mono.readInt16LE(958)).toBe(2000);

    const up = new Upsampler();
    const speech = Buffer.alloc(8);
    [100, 300, 500, 700].forEach((v, i) => void speech.writeInt16LE(v, i * 2));
    const stereo = Buffer.concat([up.push(speech.subarray(0, 3)), up.push(speech.subarray(3))]);
    expect(stereo.length).toBe(32);
    const left = Array.from({ length: 8 }, (_, i) => stereo.readInt16LE(i * 4));
    expect(left).toEqual([50, 100, 200, 300, 400, 500, 600, 700]);
    expect(stereo.readInt16LE(2)).toBe(stereo.readInt16LE(0));
  });

  it('reads one word as an answer and anything else as a request', () => {
    expect(['はい', 'うん。', 'OK', 'yes!', '許可します'].map(yesNo)).toEqual([true, true, true, true, true]);
    expect(['いいえ', 'だめ', 'no', '拒否'].map(yesNo)).toEqual([false, false, false, false]);
    expect(['はい、でもテストも直して', 'yes please run the tests', ''].map(yesNo)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('splits long text at line ends', () => {
    const parts = split(`${'a'.repeat(60)}\n${'b'.repeat(60)}\n${'c'.repeat(60)}`, 130);
    expect(parts).toEqual([`${'a'.repeat(60)}\n${'b'.repeat(60)}`, 'c'.repeat(60)]);
    expect(split('x'.repeat(250), 100).map((p) => p.length)).toEqual([100, 100, 50]);
  });

  it('describes what Claude Code wants to do from whatever the hook could fill in', () => {
    // What Claude Code leaves in place when the hook's input has no such field.
    const unfilled = (path: string) => `$${'{'}${path}}`;
    expect(
      describeRequest({
        tool: 'Bash',
        command: 'git push',
        description: 'Push the branch',
        input: unfilled('tool_input'),
      }),
    ).toBe('Bash: git push\n(Push the branch)');
    expect(describeRequest({ tool: 'Edit', command: unfilled('tool_input.command'), file_path: 'src/a.ts' })).toBe(
      'Edit: src/a.ts',
    );
    expect(describeRequest({ tool: 'mcp__x__y', input: { id: 3 }, command: '' })).toBe('mcp__x__y: {"id":3}');
    expect(describeRequest({ tool: unfilled('tool_name') })).toBe('a tool');
  });
});
