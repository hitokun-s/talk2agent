import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { FrontDesk, type FrontTool, McpTools, readFrontFile } from '../src/front.js';
import { hookOutput } from '../src/hook.js';
import { Hub } from '../src/hub.js';
import type { Llm, ToolCall, Turn } from '../src/voices/llm.js';
import type { Voice, VoiceEvents } from '../src/voices/types.js';

const call = (name: string, args: object = {}): ToolCall => ({
  id: `c_${name}`,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

/** A model that follows a script: each step is what it says, or the tools it calls. */
function scripted(steps: (string | ToolCall[])[]) {
  const turns: Turn[] = [];
  const llm: Llm = async (turn) => {
    turns.push({ ...turn, messages: turn.messages.map((m) => ({ ...m })) });
    const step = steps.shift();
    if (typeof step === 'string') {
      turn.onText(step);
      return [];
    }
    return step ?? [];
  };
  return { llm, turns };
}

const count: FrontTool = {
  name: 'works__count',
  description: 'How many works there are.',
  parameters: { type: 'object', properties: {} },
  call: async () => '5 works',
};
const request = { lines: [{ role: 'user' as const, text: 'How many works are there?' }], language: 'ja' };
const never = () => new AbortController().signal;

describe('the fast front', () => {
  it('answers from what a tool shows', async () => {
    const { llm, turns } = scripted([[call('works__count')], '五つあります。']);
    const desk = new FrontDesk(
      llm,
      async () => [count],
      () => 'Use count for totals.',
    );
    expect(await desk.answer(request, never())).toEqual({ text: '五つあります。', calls: 1 });
    expect(turns[0]!.messages[0]!.content).toContain('Japanese');
    expect(turns[0]!.messages[0]!.content).toContain('Use count for totals.');
    expect(turns[0]!.messages[1]!.content).toContain('User: How many works are there?');
    expect((turns[0]!.tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual([
      'works__count',
      'pass',
    ]);
    expect(turns[1]!.messages.at(-1)).toMatchObject({ role: 'tool', content: '5 works' });
  });

  it('passes when the model says so, and takes an answer without a lookup for a guess', async () => {
    const passed = new FrontDesk(
      scripted([[call('pass')]]).llm,
      async () => [count],
      () => '',
    );
    expect(await passed.answer(request, never())).toEqual({ why: 'passed', calls: 0 });
    const guessed = new FrontDesk(
      scripted(['Probably five.']).llm,
      async () => [count],
      () => '',
    );
    expect(await guessed.answer(request, never())).toEqual({ why: 'answered without looking', calls: 0 });
  });

  it('does not count a failed call as having looked, and stops after a few rounds', async () => {
    const broken: FrontTool = {
      ...count,
      call: async () => {
        throw new Error('no such work');
      },
    };
    const { llm, turns } = scripted([[call('works__count')], 'Five.']);
    expect(
      await new FrontDesk(
        llm,
        async () => [broken],
        () => '',
      ).answer(request, never()),
    ).toMatchObject({
      why: 'answered without looking',
    });
    expect(turns[1]!.messages.at(-1)!.content).toContain('The call failed: no such work');
    const again = () => [call('works__count')];
    const stuck = new FrontDesk(
      scripted([again(), again(), again(), again(), again()]).llm,
      async () => [count],
      () => '',
    );
    expect(await stuck.answer(request, never())).toEqual({ why: 'too many lookups', calls: 3 });
  });

  it('has nothing to do without tools', async () => {
    const { llm, turns } = scripted(['x']);
    expect(
      await new FrontDesk(
        llm,
        async () => [],
        () => '',
      ).answer(request, never()),
    ).toEqual({
      why: 'no tools',
      calls: 0,
    });
    expect(turns).toHaveLength(0);
  });
});

describe('where the front’s file comes from', () => {
  it('uses the file the user named, and only offers one that lies in the project', () => {
    const dir = mkdtempSync(join(tmpdir(), 't2a-project-'));
    mkdirSync(join(dir, '.claude'));
    writeFileSync(join(dir, '.claude/t2a-front.json'), '{"mcpServers":{}}');
    const kept = join(dir, '.claude/t2a-front.json');
    const pick = (env: Record<string, string>) => {
      const { front, frontOffer } = loadConfig({ CLAUDE_PROJECT_DIR: dir, ...env });
      return { front, frontOffer };
    };
    expect(pick({})).toEqual({ front: undefined, frontOffer: kept });
    expect(pick({ T2A_FRONT: '.claude/t2a-front.json' })).toEqual({ front: kept, frontOffer: undefined });
    expect(pick({ T2A_FRONT: '0' })).toEqual({ front: undefined, frontOffer: undefined });
    // Named, but not there: this project has none.
    expect(loadConfig({ CLAUDE_PROJECT_DIR: dir, T2A_FRONT: 'elsewhere.json' }).front).toBeUndefined();
  });
});

describe('the front’s tools', () => {
  it('starts the listed servers with their own environment and offers only the tools allowed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 't2a-front-'));
    writeFileSync(join(dir, 'notes.md'), '---\nname: x\n---\nUse count.\n');
    writeFileSync(
      join(dir, 'front.json'),
      JSON.stringify({
        mcpServers: {
          lookup: {
            command: process.execPath,
            args: [resolve('test/fixtures/lookup-server.mjs')],
            env: { MODE: 'read-only' },
            tools: ['count'],
          },
        },
        notes: 'notes.md',
      }),
    );
    const { file, notes } = readFrontFile(join(dir, 'front.json'));
    expect(notes).toBe('Use count.');
    process.env.OPENAI_API_KEY = 'sk-must-not-leak';
    const tools = new McpTools(file, process.cwd());
    try {
      const list = await tools.list();
      expect(list.map((t) => t.name)).toEqual(['lookup__count']);
      // The server gets what its entry says, and not the keys of the voice providers.
      expect(await list[0]!.call({ kind: 'works' }, never())).toBe('5 works (secret: none, mode: read-only)');
    } finally {
      delete process.env.OPENAI_API_KEY;
      tools.close();
    }
  });
});

function fakeVoice() {
  const said: string[] = [];
  const state = { events: undefined as unknown as VoiceEvents };
  const voice: Voice = {
    id: 'fake',
    label: 'Fake',
    transport: 'pcm',
    speakers: {},
    unavailable: () => null,
    async connect(_options, events) {
      state.events = events;
      events.ready();
      return { note: () => {}, speak: (text) => said.push(text), close: () => {} };
    },
  };
  return { voice, said, state };
}

/** A front whose answer the test gives when it wants to. */
function slowFront() {
  const asked: { lines: { role: string; text: string }[]; language: string; signal: AbortSignal }[] = [];
  let settle!: (outcome: { text?: string; why?: string; calls: number }) => void;
  const desk = (
    r: { lines: { role: 'user' | 'assistant'; text: string }[]; language: string },
    signal: AbortSignal,
  ) => {
    asked.push({ ...r, signal });
    return new Promise<{ text?: string; why?: string; calls: number }>((resolve) => {
      settle = resolve;
    });
  };
  const answer = async (text?: string) => {
    settle({ text, calls: 1 });
    await Promise.resolve();
  };
  return { desk, asked, answer };
}

describe('the front beside the agent', () => {
  let hub: Hub;
  beforeEach(() => {
    hub = new Hub(600_000);
  });
  afterEach(() => hub.close());

  async function calling() {
    const f = fakeVoice();
    const front = slowFront();
    hub.frontDesk = front.desk;
    await hub.start(f.voice, { language: 'ja' });
    f.state.events.transcript('user', 'How many works?');
    return { ...f, front };
  }

  it('is asked at the same moment as the agent, and is heard when it answers first', async () => {
    const { said, state, front } = await calling();
    const next = hub.next(never());
    state.events.task('a');
    const task = (await next) as { id: string; front?: string };
    expect(task.front).toBeUndefined();
    expect(front.asked).toMatchObject([{ language: 'ja', lines: [{ role: 'user', text: 'How many works?' }] }]);
    await front.answer('Five.');
    expect(said).toEqual(['Five.']);

    // The agent's own answer crossed with it: one answer is enough.
    expect(hub.answer('a', 'There are five.')).toEqual({ heard: true, held: 'Five.' });
    expect(said).toEqual(['Five.']);
    expect(hub.unanswered()).toEqual([]);
    // What it then adds is said.
    expect(hub.answer('a', 'Correction: six.')).toEqual({ heard: true });
    expect(said).toEqual(['Five.', 'Correction: six.']);
  });

  it('tells the agent between its steps, which then closes the task without a word', async () => {
    const { said, state, front } = await calling();
    const next = hub.next(never());
    state.events.task('a');
    await next;
    await front.answer('Five.');
    const told = hookOutput(hub, 'PostToolBatch', (t) => t) as { hookSpecificOutput: { additionalContext: string } };
    expect(told.hookSpecificOutput.additionalContext).toContain('"said": "Five."');
    expect(told.hookSpecificOutput.additionalContext).toContain('silent: true');
    expect(hookOutput(hub, 'PostToolBatch', (t) => t)).toEqual({});
    expect(hub.answer('a', '', undefined, true)).toEqual({ heard: true });
    expect(said).toEqual(['Five.']);
  });

  it('lets the agent correct what it was told the front said', async () => {
    const { said, state, front } = await calling();
    const next = hub.next(never());
    state.events.task('a');
    await next;
    await front.answer('Five.');
    expect(hub.drainFront()).toEqual([{ task_id: 'a', said: 'Five.' }]);
    expect(hub.answer('a', 'Six, counting the new one.')).toEqual({ heard: true });
    expect(said).toEqual(['Five.', 'Six, counting the new one.']);
  });

  it('gives a busy agent the front’s answer with the task', async () => {
    const { said, state, front } = await calling();
    state.events.task('a');
    await front.answer('Five.');
    // Nobody is in the terminal yet: the voice says so, and the front answers all the same.
    expect(said).toEqual([expect.stringContaining('Nobody is listening'), 'Five.']);
    expect(await hub.next(never())).toMatchObject({ id: 'a', front: 'Five.' });
    expect(hub.drainFront()).toEqual([]);
    expect(hub.answer('a', '', undefined, true)).toEqual({ heard: true });
    expect(said).toHaveLength(2);
  });

  it('starts on the user’s words before the voice has made a task of them', async () => {
    vi.useFakeTimers();
    try {
      const { said, state, front } = await calling();
      const next = hub.next(never());
      // "How many works?" was heard in `calling`. Nothing happens while the user may still be talking.
      expect(front.asked).toHaveLength(0);
      vi.advanceTimersByTime(300);
      expect(front.asked).toHaveLength(1);
      await front.answer('Five.');
      // Nobody asked for anything yet: the answer waits.
      expect(said).toEqual([]);
      vi.advanceTimersByTime(700);
      state.events.task('a');
      // The run was over already, so the agent gets the answer with the task.
      expect(await next).toMatchObject({ id: 'a', front: 'Five.' });
      expect(front.asked).toHaveLength(1);
      expect(said).toEqual(['Five.']);
      expect(hub.drainFront()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an early start when the user goes on talking', async () => {
    vi.useFakeTimers();
    try {
      const { said, state, front } = await calling();
      const next = hub.next(never());
      vi.advanceTimersByTime(300);
      state.events.transcript('user', ' And how many chapters?');
      expect(front.asked[0]!.signal.aborted).toBe(true);
      state.events.task('a');
      await next;
      // The task came before the words had settled again: the front starts on all of them.
      expect(front.asked).toHaveLength(2);
      expect(front.asked[1]!.lines.at(-1)!.text).toBe('How many works? And how many chapters?');
      await front.answer('Five works.');
      expect(said).toEqual(['Five works.']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let the agent close a task in silence that the front never answered', async () => {
    const { said, state, front } = await calling();
    const next = hub.next(never());
    state.events.task('a');
    await next;
    await front.answer(undefined);
    expect(hub.answer('a', 'Five.', undefined, true)).toEqual({ heard: true });
    expect(said).toEqual(['Five.']);
  });

  it('leaves a request to the agent alone when there is no call to answer in', async () => {
    const front = slowFront();
    hub.frontDesk = front.desk;
    hub.type('How many works?');
    expect(front.asked).toHaveLength(0);
    expect(await hub.next(never())).toMatchObject({ request: 'How many works?' });
  });

  it('stops the front when the agent answers first, and says nothing when the front passes', async () => {
    const { said, state, front } = await calling();
    const next = hub.next(never());
    state.events.task('a');
    await next;
    expect(hub.answer('a', 'Five.')).toEqual({ heard: true });
    expect(front.asked[0]!.signal.aborted).toBe(true);
    await front.answer('Late.');
    expect(said).toEqual(['Five.']);

    const second = hub.next(never());
    state.events.task('b');
    await second;
    await front.answer(undefined);
    expect(said).toEqual(['Five.']);
    expect(hub.answer('b', 'Done.')).toEqual({ heard: true });
    expect(said).toEqual(['Five.', 'Done.']);
  });
});
