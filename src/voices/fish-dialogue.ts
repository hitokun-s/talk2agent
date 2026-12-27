import { log } from '../log.js';
import { languageName } from '../prompt.js';
import type { FishEvent } from './fish-socket.js';
import type { Llm, Message } from './llm.js';
import type { VoiceEvents } from './types.js';

/** How the dialogue speaks. `FishSocket` implements it; tests fake it. */
export interface Mouth {
  say(replyId: string, text: string, o?: { for?: string; flush?: boolean; last?: boolean }): void;
  cancel(replyId: string): void;
}

/** One answer: a model turn and the speech that comes out of it. */
interface Run {
  replyId: string;
  /** Set while Fish is only guessing that the user has finished. */
  eagerId?: string;
  message: Message;
  abort: AbortController;
  committed: boolean;
  /** Resolves true once the user's turn is final, false if the run was dropped before that. */
  approved: Promise<boolean>;
  approve(ok: boolean): void;
  generated: Promise<void>;
  generating: boolean;
  spoke: boolean;
  /** How much of the answer the page has been shown. */
  shown: number;
  /** The page already received the exact words in a result event. */
  displayedResult?: boolean;
  /** Fish has finished with this reply; later text must go out under a new id. */
  replyDone: boolean;
  /** Text that was written but that the user did not get to hear. */
  unheard: string;
}

const TOOL = {
  type: 'function',
  function: {
    name: 'ask_agent',
    description: 'Hand work or a question to the coding agent. Its answer arrives later, by itself.',
    parameters: {
      type: 'object',
      properties: {
        request: {
          type: 'string',
          description:
            "The user's own words, as they said them. Fix only obvious mishearings. Do not widen, narrow, interpret or answer it; the agent also sees the conversation.",
        },
      },
      required: ['request'],
    },
  },
};

/** Offered only while Claude Code waits for an answer, and only in calls that may give one. */
const PERMISSION_TOOL = {
  type: 'function',
  function: {
    name: 'answer_permission',
    description:
      "Pass on the user's answer to the permission question that is open. Only for a clear yes or a clear no, said by the user after you asked.",
    parameters: {
      type: 'object',
      properties: {
        allow: { type: 'boolean', description: 'true: the user said yes. false: the user said no.' },
      },
      required: ['allow'],
    },
  },
};

const MAX_HISTORY = 80;
const UNDECIDED_MS = 1500;
/** Fish accepts 4,096 bytes of text per frame. */
const MAX_CHUNK = 1000;
const SPEECH_CHUNK = /[\s、。，．,.!?！？]$/;

/**
 * Fish Audio Live listens and speaks but does not think. This class does the thinking: it runs a
 * small LLM for the conversation, starts answering while the user is only pausing, hands work to
 * the agent through a tool, and works in the agent's results when nobody is talking.
 */
export class FishDialogue {
  private readonly history: Message[] = [];
  private readonly runs = new Map<string, Run>();
  /** The answer the user is hearing or about to hear. */
  private current?: Run;
  /** An answer prepared during a pause, held back until the turn is final. */
  private eager?: Run;
  /** Results from the agent, waiting for a gap in the conversation. */
  private readonly inbox: string[] = [];
  private readonly answers: string[] = [];
  private answerTimer?: NodeJS.Timeout;
  /** The permission question the user has been asked, until they answer. */
  private question?: { answer(allow: boolean): void };
  private userTalking = false;
  private counter = 0;
  private stopped = false;

  constructor(
    private readonly system: string,
    private readonly llm: Llm,
    private readonly mouth: Mouth,
    private readonly events: Pick<VoiceEvents, 'transcript' | 'task' | 'error' | 'flush'>,
    private readonly language: string,
  ) {}

  note(text: string) {
    this.remember({ role: 'system', content: `[Progress, not to be announced] ${text}` });
  }

  /** Fish only speaks text it is given, so the first words have to be written like any other. */
  greet(instruction: string) {
    if (this.stopped || this.current || this.eager || this.userTalking) return;
    this.remember({ role: 'system', content: instruction });
    this.current = this.answer(undefined, undefined, []);
  }

  speak(text: string) {
    this.inbox.push(
      `[The agent reports. Tell the user now, in your own words, as your own work. Do not hand it over again.]\n${text}`,
    );
    this.pump();
  }

  /**
   * Has the voice ask whether Claude Code may do `text`. The user's yes or no comes back through
   * `answer`, once. Returns how to close the question when it was settled elsewhere.
   */
  permission(text: string, answer: (allow: boolean) => void): () => void {
    const question = { answer };
    this.question = question;
    this.inbox.push(
      `[Permission is needed for this, and nothing happens until the user answers: ${text}\nAsk the user now, in one short sentence that says what it is, whether to allow it. When they answer, call answer_permission.]`,
    );
    log('fish.permission.asked');
    this.pump();
    return () => {
      if (this.question !== question) return;
      this.question = undefined;
      this.remember({
        role: 'system',
        content:
          '[The permission question is closed: it was answered in another way, or it timed out. Do not ask it again.]',
      });
    };
  }

  speakAnswer(text: string) {
    if (this.stopped || !text.trim()) return;
    this.answers.push(text);
    log('fish.answer.queued', { busy: !!this.current, eager: !!this.eager, talking: this.userTalking });
    this.pump();
  }

  stop() {
    clearTimeout(this.answerTimer);
    this.stopped = true;
    for (const run of this.runs.values()) this.drop(run);
  }

  /** A new connection takes over: nothing that was being said survives, the history does. */
  reconnected() {
    for (const run of [...this.runs.values()]) {
      this.drop(run);
      this.settle(run, '');
    }
    this.current = this.eager = undefined;
    this.userTalking = false;
    this.pump();
  }

  receive(e: FishEvent) {
    switch (e.type) {
      case 'turn.speech_started':
        this.userTalking = true;
        return;
      case 'turn.speech_ended':
        this.userTalking = false;
        // An interruption normally ends in a committed or dropped turn. If neither comes, carry on.
        if (this.current?.replyDone) setTimeout(() => void this.resume(), UNDECIDED_MS).unref();
        return this.pump();
      case 'turn.eager':
        if (this.eager) this.discard(this.eager);
        this.eager = this.answer(this.heard(e), e.eager_id);
        return;
      case 'turn.resumed':
        if (this.eager?.eagerId === e.eager_id) this.discard(this.eager!);
        return;
      case 'turn.committed':
        return this.committed(e);
      case 'turn.dropped':
        this.userTalking = false;
        if (this.eager) this.discard(this.eager);
        void this.resume();
        return;
      case 'reply.interrupted':
        return this.events.flush();
      case 'reply.done':
        return this.replyDone(e);
    }
  }

  private committed(e: FishEvent) {
    this.userTalking = false;
    const text = String(e.text ?? '').trim();
    const eager = this.eager;
    if (text) this.events.transcript('user', `${text} `);

    if (e.kind === 'aside') {
      // Said to someone else, or over the top of an answer that should go on.
      if (eager) this.discard(eager);
      if (text) this.remember({ role: 'user', content: `[Aside, not necessarily to you] ${text}` });
      void this.resume();
      return;
    }

    const previous = this.current;
    this.current = undefined;
    if (previous) this.drop(previous);
    this.remember({ role: 'user', content: this.heard(e) });
    if (eager && eager.eagerId === e.approved_eager_id) {
      this.eager = undefined;
      eager.committed = true;
      this.current = eager;
      this.remember(eager.message);
      eager.approve(true);
      this.show(eager);
      // Fish gives up on a held answer after a while; then it has to be said again.
      if (eager.replyDone) void this.resume();
      return;
    }
    if (eager) this.discard(eager);
    this.takeInbox();
    this.current = this.answer();
  }

  /**
   * Fish guesses the language of every turn and cannot be told which to expect. A short Japanese
   * word can come back as Portuguese, and the model would then answer in Portuguese.
   */
  private heard(e: FishEvent): string {
    const text = String(e.text ?? '').trim();
    if (!text || !e.language || e.language === this.language) return text;
    const ours = languageName(this.language);
    return `${text}\n[Note from the speech recognizer, not from the user: this was taken for ${languageName(e.language)}, which may be a mistake. Answer in ${ours}, unless the user has asked you to speak another language. If it makes no sense, say in ${ours} that you did not catch it.]`;
  }

  private replyDone(e: FishEvent) {
    const run = this.runs.get(e.reply_id);
    if (!run) return;
    run.replyDone = true;
    const heard = String(e.heard_text ?? '').trim();
    run.unheard = e.status === 'completed' ? '' : e.unheard_text || (heard ? '' : (run.message.content ?? ''));
    // The page has the words as they were sent. Only add what it has not seen, or that they were cut.
    if (!run.displayedResult) {
      if (run.shown) this.events.transcript('assistant', e.status === 'completed' ? ' ' : '… ');
      else if (heard) this.events.transcript('assistant', `${heard} `);
    }
    this.settle(run, heard);
    log('fish.reply.done', { completed: e.status === 'completed', heard: heard.length });
    if (run !== this.current) return;
    if (e.status === 'completed') {
      this.current = undefined;
      return this.pump();
    }
    // While the user is talking, wait to see whether it is a real turn.
    if (!this.userTalking) void this.resume();
  }

  /** Carries on after a cough, an echo, or a word to somebody else. */
  private async resume() {
    const run = this.current;
    if (!run?.replyDone) return this.pump();
    await run.generated;
    if (this.current !== run || this.stopped) return;
    this.current = undefined;
    const rest = run.unheard.trim();
    if (!rest) return this.pump();
    this.readAloud(rest, run.displayedResult);
  }

  private readAloud(rest: string, displayedResult = false) {
    const next = this.newRun();
    next.committed = true;
    next.displayedResult = displayedResult;
    next.generating = false;
    this.current = next;
    this.remember(next.message);
    const chars = Array.from(rest);
    for (let i = 0; i < chars.length; i += MAX_CHUNK) this.utter(next, chars.slice(i, i + MAX_CHUNK).join(''));
    this.utter(next, '', true);
  }

  /** Starts an answer; with an `eagerId`, one that is only played if the turn turns out final. */
  private answer(provisional?: string, eagerId?: string, tools: unknown[] = this.tools()): Run {
    const run = this.newRun(eagerId);
    const messages: Message[] = [
      { role: 'system', content: this.system },
      // An answer nobody has heard anything of yet is an empty message, which the API rejects.
      ...this.history.filter((m) => m.role !== 'assistant' || m.content || m.tool_calls),
    ];
    if (eagerId) messages.push({ role: 'user', content: provisional ?? '' });
    else {
      run.committed = true;
      run.approve(true);
      this.remember(run.message);
    }
    run.generated = this.generate(run, messages, tools)
      .catch((e) => {
        if (run.abort.signal.aborted) return;
        this.events.error((e as Error).message);
        this.mouth.cancel(run.replyId);
        this.settle(run, '');
        if (this.current === run) this.current = undefined;
        if (this.eager === run) this.eager = undefined;
        this.pump();
      })
      .finally(() => {
        run.generating = false;
        this.forget(run);
      });
    return run;
  }

  private async generate(run: Run, messages: Message[], tools: unknown[]) {
    const { signal } = run.abort;
    const turn = async (offered: unknown[], extra: Message[] = []) => {
      let buffer = '';
      const calls = await this.llm({
        messages: [...messages, ...extra],
        ...(offered.length ? { tools: offered } : {}),
        signal,
        onText: (delta) => {
          if (signal.aborted) return;
          buffer += delta;
          if (buffer.length < 12 && !SPEECH_CHUNK.test(buffer)) return;
          this.utter(run, buffer);
          buffer = '';
        },
      });
      signal.throwIfAborted();
      if (buffer) this.utter(run, buffer);
      return calls;
    };

    const calls = await turn(tools);
    if (calls.length) {
      // While the user may still be talking, nothing irreversible happens.
      if (!(await run.approved)) return;
      const results = calls.map((call): Message => {
        if (call.function.name === PERMISSION_TOOL.function.name) return this.answered(call);
        const id = `fish_${++this.counter}`;
        let request = call.function.arguments;
        try {
          request = JSON.parse(request).request ?? request;
        } catch {
          // The raw text is still better than losing the request.
        }
        this.events.task(id, request);
        return {
          role: 'tool',
          tool_call_id: call.id,
          content: 'Handed over. The result is not known yet; it will arrive as a system message.',
        };
      });
      run.message.tool_calls = calls;
      const at = this.history.indexOf(run.message);
      if (at < 0) this.history.push(run.message, ...results);
      else this.history.splice(at + 1, 0, ...results);
      if (!run.spoke) {
        await turn(
          [],
          [
            { ...run.message, content: null },
            ...results,
            { role: 'system', content: 'Acknowledge in a few words, without promising a result.' },
          ],
        );
      }
    }
    if (run.spoke) this.utter(run, '', true);
    else {
      this.settle(run, '');
      if (this.current === run) this.current = undefined;
      this.pump();
    }
  }

  private tools(): unknown[] {
    return this.question ? [TOOL, PERMISSION_TOOL] : [TOOL];
  }

  /** The user's yes or no to the open permission question. */
  private answered(call: { id: string; function: { arguments: string } }): Message {
    const question = this.question;
    let allow: unknown;
    try {
      allow = JSON.parse(call.function.arguments).allow;
    } catch {
      // No answer is safer than a guessed one.
    }
    if (!question || typeof allow !== 'boolean') {
      return {
        role: 'tool',
        tool_call_id: call.id,
        content: 'No permission question is open, so nothing was allowed or denied. Do not say that it was.',
      };
    }
    this.question = undefined;
    log('fish.permission.answered', { allow });
    question.answer(allow);
    return {
      role: 'tool',
      tool_call_id: call.id,
      content: allow ? 'Passed on: allowed. The agent carries on.' : 'Passed on: denied. The agent will not do it.',
    };
  }

  private utter(run: Run, text: string, last = false) {
    if (run.replyDone) {
      run.unheard += text;
      return;
    }
    const first = !run.spoke;
    run.spoke = true;
    // Until Fish reports what was heard, assume all of it.
    run.message.content = (run.message.content ?? '') + text;
    this.mouth.say(run.replyId, text, {
      ...(first && !run.committed ? { for: run.eagerId } : {}),
      ...(last ? { last: true } : {}),
    });
    this.show(run);
  }

  /**
   * Puts the words on the page when they go out, not when Fish has finished saying them. An answer
   * to a turn that may not be over yet is held back: it may never be said.
   */
  private show(run: Run) {
    if (!run.committed || run.replyDone || run.displayedResult) return;
    const text = run.message.content ?? '';
    if (text.length <= run.shown) return;
    this.events.transcript('assistant', text.slice(run.shown));
    run.shown = text.length;
  }

  /** Tells the user what the agent reported, as soon as nobody is talking. */
  private pump() {
    if (this.stopped || (!this.inbox.length && !this.answers.length)) return;
    if (this.current || this.eager || this.userTalking) {
      // A short acknowledgement can miss reply.done. Do not wait forever behind it.
      const run = this.current;
      if (this.answers.length && run?.message.tool_calls && !this.answerTimer) {
        const delay = Math.max(12000, (run.message.content?.length ?? 0) * 500);
        this.answerTimer = setTimeout(() => {
          this.answerTimer = undefined;
          if (this.stopped || !this.answers.length) return;
          if (run !== this.current) return this.pump();
          if (this.userTalking || this.eager || !run.message.tool_calls) return;
          log('fish.ack.timeout');
          this.current = undefined;
          this.discard(run);
          this.pump();
        }, delay);
        this.answerTimer.unref();
      }
      return;
    }
    clearTimeout(this.answerTimer);
    this.answerTimer = undefined;
    const answer = this.answers.shift();
    if (answer) {
      log('fish.answer.sending', { chars: answer.length });
      this.readAloud(answer, true);
      return;
    }
    this.takeInbox();
    // Without the tool, so that a report cannot be handed straight back as a new request.
    this.current = this.answer(undefined, undefined, []);
  }

  private takeInbox() {
    for (const content of this.inbox.splice(0)) this.remember({ role: 'system', content });
  }

  private newRun(eagerId?: string): Run {
    let approve!: (ok: boolean) => void;
    const approved = new Promise<boolean>((resolve) => (approve = resolve));
    const run: Run = {
      replyId: `r-${++this.counter}`,
      eagerId,
      message: { role: 'assistant', content: null },
      abort: new AbortController(),
      committed: false,
      approved,
      approve,
      generated: Promise.resolve(),
      generating: true,
      spoke: false,
      shown: 0,
      replyDone: false,
      unheard: '',
    };
    this.runs.set(run.replyId, run);
    return run;
  }

  /** Stops writing an answer. What was heard of it stays in the history. */
  private drop(run: Run) {
    run.abort.abort();
    run.approve(false);
    if (!run.spoke) this.settle(run, '');
    this.forget(run);
  }

  /** Throws away an answer that was prepared too early. */
  private discard(run: Run) {
    this.drop(run);
    if (run.spoke) this.mouth.cancel(run.replyId);
    if (this.eager === run) this.eager = undefined;
    this.runs.delete(run.replyId);
  }

  /** The history holds what the user heard, not what was written. */
  private settle(run: Run, heard: string) {
    run.message.content = heard || null;
    const at = this.history.indexOf(run.message);
    if (at >= 0 && !heard && !run.message.tool_calls && !run.generating) this.history.splice(at, 1);
    this.forget(run);
  }

  private forget(run: Run) {
    if (!run.generating && (run.replyDone || !run.spoke)) this.runs.delete(run.replyId);
  }

  private remember(message: Message) {
    this.history.push(message);
    while (this.history.length > MAX_HISTORY) this.history.shift();
    // A tool result must not outlive the call it belongs to.
    while (this.history[0]?.role === 'tool') this.history.shift();
  }
}
