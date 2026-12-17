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

  it('hands a waiting agent the task with what was said', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    const next = hub.next(never());
    f.state.events.transcript('user', 'Run the ');
    f.state.events.transcript('user', 'tests');
    f.state.events.task('a');
    expect(await next).toMatchObject({ id: 'a', conversation: [{ role: 'user', text: 'Run the tests' }], before: [] });
    expect(hub.agent).toBe('working');
    expect(hub.reply('a', 'All green')).toBe(true);
    expect(f.said).toEqual(['All green']);
  });

  it('gives each task only the new lines, and the old ones as context', async () => {
    const f = fakeVoice();
    await hub.start(f.voice, { language: 'en' });
    f.state.events.transcript('user', 'first');
    f.state.events.task('a');
    f.state.events.transcript('user', 'second');
    f.state.events.task('b');
    const [a, b] = hub.drain();
    expect(a!.conversation.map((l) => l.text)).toEqual(['first']);
    expect(b!.conversation.map((l) => l.text)).toEqual(['second']);
    expect(b!.before.map((l) => l.text)).toEqual(['first']);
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
