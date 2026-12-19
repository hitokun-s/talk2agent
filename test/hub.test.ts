import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hub, type HubEvent } from '../src/hub.js';
import type { Voice, VoiceEvents } from '../src/voices/types.js';

function fakeVoice() {
  const said: string[] = [];
  const notes: string[] = [];
  const state = { events: undefined as unknown as VoiceEvents, closed: 0, history: [] as unknown[] };
  const voice: Voice = {
    id: 'fake',
    label: 'Fake',
    transport: 'pcm',
    speakers: {},
    unavailable: () => null,
    async connect(options, events) {
      state.events = events;
      state.history = options.history;
      events.ready();
      return {
        note: (text) => notes.push(text),
        speak: (text) => said.push(text),
        close: () => state.closed++,
      };
    },
  };
  return { voice, said, notes, state };
}

const never = () => new AbortController().signal;

describe('Hub', () => {
  let hub: Hub;
  let log: HubEvent[];
  beforeEach(() => {
    vi.useFakeTimers();
    hub = new Hub(600_000);
    log = [];
    hub.onEvent = (e) => log.push(e);
  });
  afterEach(() => {
    hub.close();
    vi.useRealTimers();
  });

  it('keeps a Steer request for the next listener through the interrupted turn', async () => {
    hub.type('stop that');
    const { revision } = hub.backlog;
    expect(hub.steer(revision - 1)).toBe(false);
    expect(hub.steer(revision)).toBe(true);
    expect(hub.steer(revision)).toBe(false);
    expect(hub.drain()).toEqual([]);
    expect(await hub.next(never())).toMatchObject({ request: 'stop that' });
    expect(hub.backlog.queued).toBe(0);
    hub.type('another');
    expect(hub.steer(hub.backlog.revision)).toBe(true);
    vi.advanceTimersByTime(5001);
    expect(hub.drain()).toHaveLength(1);
  });

  it('announces permission prompts only during a call, without taking a task', async () => {
    const f = fakeVoice();
    hub.permissionNotice();
    expect(log).toEqual([]);
    await hub.start(f.voice, { language: 'ja' });
    hub.type('pending');
    const before = hub.backlog;
    hub.permissionNotice();
    expect(f.said.at(-1)).toContain('cannot grant permission');
    expect(log.at(-1)).toEqual({ type: 'permission' });
    expect(hub.backlog).toEqual(before);
    hub.drain();
    expect(hub.backlog.revision).not.toBe(before.revision);
  });

  it('hands a waiting agent the task with what was said', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    const next = hub.next(never());
    f.state.events.transcript('user', 'Run the ');
    f.state.events.transcript('user', 'tests');
    f.state.events.task('a');
    expect(await next).toMatchObject({ id: 'a', conversation: [{ role: 'user', text: 'Run the tests' }] });
    expect(hub.agent).toBe('working');
    expect(hub.reply('a', 'All green')).toBe(true);
    expect(f.said).toEqual(['All green']);
  });

  it('keeps a sentence whole when the other side talks over it', async () => {
    const f = fakeVoice();
    const lines: number[] = [];
    hub.onEvent = (e) => e.type === 'transcript' && lines.push(e.line);
    await hub.start(f.voice, { language: 'ja' });
    // What GPT-Live really sends while it says "mm-hm" under the user's words.
    for (const [role, delta] of [
      ['user', 'もしもし、聞こ'],
      ['assistant', 'はい'],
      ['user', 'え'],
      ['assistant', '、聞'],
      ['user', 'ます?'],
      ['assistant', 'こえてますよ。'],
    ] as const) {
      f.state.events.transcript(role, delta);
    }
    f.state.events.task('a');
    expect(hub.drain()[0]!.conversation).toEqual([
      { role: 'user', text: 'もしもし、聞こえます?' },
      { role: 'assistant', text: 'はい、聞こえてますよ。' },
    ]);
    // The page puts each piece into the right bubble.
    expect(lines).toEqual([1, 2, 1, 2, 1, 2]);
  });

  it('starts a new line when a speaker comes back after a pause', async () => {
    vi.useFakeTimers();
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.transcript('user', 'One.');
    f.state.events.transcript('assistant', 'Sure.');
    vi.advanceTimersByTime(5000);
    f.state.events.transcript('user', 'Two.');
    f.state.events.task('a');
    expect(hub.drain()[0]!.conversation.map((l) => l.text)).toEqual(['One.', 'Sure.', 'Two.']);
  });

  it('hands over only the end of a very long chat', async () => {
    vi.useFakeTimers();
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    for (let i = 0; i < 100; i++) {
      f.state.events.transcript(i % 2 ? 'assistant' : 'user', `line ${i} ${'x'.repeat(i === 99 ? 2000 : 0)}`);
      vi.advanceTimersByTime(5000);
    }
    f.state.events.task('a');
    const { conversation } = hub.drain()[0]!;
    expect(conversation).toHaveLength(12);
    expect(conversation[0]!.text).toBe('line 88');
    expect(conversation.at(-1)!.text).toHaveLength(601);
  });

  it('gives each task only the new lines', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.transcript('user', 'first');
    f.state.events.task('a');
    f.state.events.transcript('user', 'second');
    f.state.events.task('b');
    const [a, b] = hub.drain();
    expect(a!.conversation.map((l) => l.text)).toEqual(['first']);
    expect(b!.conversation.map((l) => l.text)).toEqual(['second']);
    expect(hub.unanswered()).toEqual(['a', 'b']);
  });

  it('tells the older of two waits that it was replaced, so that they do not chase each other', async () => {
    const first = hub.next(never());
    const second = hub.next(never());
    expect(await first).toBe('replaced');
    hub.release();
    expect(await second).toBe('stopped');
  });

  it('ends a wait on abort and keeps later tasks', async () => {
    const abort = new AbortController();
    const next = hub.next(abort.signal);
    abort.abort();
    expect(await next).toBe('timeout');
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.task('a', 'do it');
    expect(await hub.next(never())).toMatchObject({ id: 'a', request: 'do it' });
  });

  it('says so when nobody listens in the terminal', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.task('a');
    expect(f.said[0]).toMatch(/Nobody is listening/);
  });

  it('keeps a result until the user comes back, along with the conversation', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.transcript('user', 'build it');
    f.state.events.task('a');
    hub.drain();
    hub.stop();
    expect(f.state.closed).toBe(1);
    expect(hub.reply('a', 'Built')).toBe(false);
    const again = fakeVoice();
    await hub.start(again.voice, { language: 'en' });
    expect(again.said).toEqual(['Built']);
    expect(again.state.history).toEqual([{ role: 'user', text: 'build it' }]);
  });

  it('starts afresh, with a greeting, when the user comes back much later', async () => {
    vi.useFakeTimers();
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.transcript('user', 'hello');
    hub.stop();
    vi.advanceTimersByTime(60_000);
    await hub.start(f.voice, { language: 'en' });
    expect(f.state.history).toEqual([{ role: 'user', text: 'hello' }]);
    hub.stop();
    vi.advanceTimersByTime(10 * 60_000);
    await hub.start(f.voice, { language: 'en' });
    expect(f.state.history).toEqual([]);
  });

  it('tells the voice about a new pace without reconnecting', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en', pace: 'fast' });
    hub.setPace('faster');
    expect(f.notes.at(-1)).toMatch(/fastest clear/);
    expect(f.state.closed).toBe(0);
  });

  it('comes back from a content-filter cut without the passage that tripped it', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.transcript('user', 'Read the opening.');
    f.state.events.transcript('assistant', 'Have you ever stood on a tall');
    f.state.events.closed('content');
    expect(hub.connected).toBe(false);
    await hub.start(f.voice, { language: 'en' });
    expect(f.state.history).toEqual([{ role: 'user', text: 'Read the opening.' }]);
    expect(f.said.at(-1)).toMatch(/content filter/);
  });

  it('ignores events from a conversation that is over', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    hub.stop();
    f.state.events.task('late');
    expect(hub.drain()).toEqual([]);
  });

  it('hangs up after a long silence, later when the agent is at work', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.task('a');
    hub.drain();
    vi.advanceTimersByTime(700_000);
    expect(hub.connected).toBe(true);
    hub.reply('a', 'ok');
    vi.advanceTimersByTime(620_000);
    expect(hub.connected).toBe(false);
    expect(log.at(-1)).toEqual({ type: 'ended', reason: 'idle' });
  });

  it('passes typed text on word for word', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    hub.type('src/a b.ts');
    expect(hub.drain()[0]).toMatchObject({ source: 'typed', request: 'src/a b.ts' });
    expect(f.notes[0]).toContain('src/a b.ts');
  });
});
