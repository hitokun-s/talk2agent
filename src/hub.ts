import { log } from './log.js';
import { type Pace, paceNote } from './prompt.js';
import type { ConnectOptions, Line, Voice, VoiceEvents, VoiceSession } from './voices/types.js';

export interface Task {
  id: string;
  /** What to do, when the voice (or the keyboard) put it into words. */
  request?: string;
  source: 'voice' | 'typed';
  /**
   * The end of what was said since the previous task, oldest first. Comes from speech recognition.
   * Nothing older: the agent remembers its own side of the conversation.
   */
  conversation: Line[];
  /** What the fast front already told the user about it, when it had answered before the agent took the task. */
  front?: string;
}

/** What the fast front is asked: see `front.ts`. Resolves with what to say, or with nothing. */
export type FrontDesk = (
  request: { lines: Line[]; language: string },
  signal: AbortSignal,
) => Promise<{ text?: string; why?: string; calls: number }>;

/** How a reply ended. */
export interface Replied {
  /** False when nobody is on the line; the user then hears it on coming back. */
  heard: boolean;
  /** The reply was not spoken, because the fast front had answered meanwhile with this. */
  held?: string;
}

/** Why a wait ended without a task. */
export type NoTask = 'timeout' | 'replaced' | 'stopped';

/** Whether somebody will pick up what the user asks for. */
export type AgentState = 'away' | 'listening' | 'working';

export type HubEvent =
  | { type: 'ready' }
  | { type: 'permission' }
  | { type: 'approval'; id: string; text: string; state: 'asked' | 'allowed' | 'denied' | 'expired' }
  | { type: 'transcript'; role: Line['role']; delta: string; line: number }
  | { type: 'task'; id: string; text: string; state: 'sent' | 'taken' | 'done' }
  | { type: 'note'; text: string }
  | { type: 'result'; text: string; details?: string }
  | { type: 'agent'; state: AgentState }
  | { type: 'usage'; seconds: number }
  | { type: 'error'; message: string }
  | { type: 'ended'; reason: string }
  | { type: 'flush' };

const RESUME_LINES = 6;
/** Coming back within this time continues the conversation; later it is a new one, with a greeting. */
const RESUME_WITHIN_MS = 2 * 60_000;
const MAX_LINES = 400;
/** A speaker who goes on within this time is still in the same sentence, whatever the other one said meanwhile. */
const SAME_LINE_MS = 2000;
/** What one task may carry to the agent. A long chat before a request must not flood the agent's context. */
const TASK_LINES = 12;
const TASK_LINE_CHARS = 600;
/** The agent is between two calls for a moment; do not report it as gone right away. */
const AWAY_AFTER_MS = 5000;
/** What the fast front sees of the conversation. */
const FRONT_LINES = 8;
/** The user has stopped adding words for this long: the front starts on what was said, before any task. */
const FRONT_EARLY_MS = 300;

/** One run of the fast front. */
interface FrontRun {
  abort: AbortController;
  started: number;
  outcome: ReturnType<FrontDesk>;
  /** Set once the run has ended well: a run that started early may be over before its task exists. */
  result?: Awaited<ReturnType<FrontDesk>>;
  answer?: string;
  told?: boolean;
}

/** Where a call comes from, when it is not the page. */
export interface Front {
  /** Speech to play, 24 kHz mono s16le. */
  audio(pcm: Uint8Array): void;
  /** Whether a spoken yes or no answers Claude Code's permission prompts in this call. */
  approves?: boolean;
}

/**
 * Joins one spoken conversation to one agent. It outlives the conversation: the user can hang up
 * and come back while the agent works, and hears the result then.
 */
export class Hub {
  onEvent: (e: HubEvent) => void = () => {};
  onAudio: (pcm: Uint8Array) => void = () => {};

  private readonly listeners = new Set<(e: HubEvent) => void>();
  private session?: VoiceSession;
  /** Who started the current call, unless it was the page. */
  private front?: Front;
  /**
   * Set while somewhere other than the terminal can answer a permission prompt with a button
   * (Discord). The user chose that for when they are away from the terminal.
   */
  approver = false;
  private readonly approvals = new Map<string, { text: string; settle(allow: boolean | undefined): void }>();
  private approvalIds = 0;
  /** The permission question the voice is putting to the user, and how to take it back. */
  private asking?: { id: string; cancel?: () => void };
  /** Counts conversations, so that a late event from an old one is ignored. */
  private epoch = 0;
  private lines: Line[] = [];
  /** The line each speaker is on, and when they last added to it. */
  private speaking: Partial<Record<Line['role'], { line: Line; id: number; at: number }>> = {};
  private lineIds = 0;
  private handedOver = 0;
  private readonly queue: Task[] = [];
  private readonly open = new Map<string, Task>();
  /** When each task arrived and was picked up, to log how long the user waited. */
  private readonly timing = new Map<string, { asked: number; taken?: number }>();
  private waiter?: (outcome: Task | NoTask) => void;
  private readonly undelivered: string[] = [];
  private typed = 0;
  private serial = 0;
  /** Looks things up while the agent works, if the project set one up. */
  frontDesk?: FrontDesk;
  /** The front's run for each task that is not answered yet, and what came of it. */
  private readonly fronts = new Map<string, FrontRun>();
  /**
   * A run that started on the user's words alone, before the voice had made a task of them. The
   * task that follows takes it over if the words are still the same; otherwise it is dropped.
   */
  private early?: { said: string; run: FrontRun };
  private earlyTimer?: NodeJS.Timeout;
  /** Answers of the front that the agent has not seen yet. */
  private readonly frontNews: { task_id: string; said: string }[] = [];
  private language = 'en';

  private awayTimer?: NodeJS.Timeout;
  private state: AgentState = 'away';
  private lastActivity = Date.now();
  private readonly idleTimer: NodeJS.Timeout;

  constructor(private readonly idleMs: number) {
    this.idleTimer = setInterval(() => this.checkIdle(), 10_000);
    this.idleTimer.unref();
  }

  /** For a second front end: the page keeps `onEvent`. Returns how to stop listening. */
  listen(listener: (e: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: HubEvent) {
    this.onEvent(e);
    for (const listener of this.listeners) listener(e);
  }

  // Only a counter crosses the browser boundary. Speech stays in the usual task flow.
  get backlog() {
    return { queued: this.queue.length, revision: this.serial };
  }

  permissionNotice() {
    if (!this.session) return;
    this.emit({ type: 'permission' });
    this.session.speak(
      'Tell the user in their language that Claude Code needs permission. They must review the prompt in Claude Code. A spoken answer cannot grant permission.',
    );
  }

  /** Whether the current call came from somewhere other than the page, which then must not end it. */
  get elsewhere() {
    return !!this.session && !!this.front;
  }

  /** Whether the user can answer a permission prompt from where they are, without the terminal. */
  get approves() {
    return this.approver || (!!this.session && !!this.front?.approves);
  }

  /**
   * Puts a permission prompt of Claude Code to the user where they are: as buttons, and by voice
   * in a call that allows it. Resolves with their answer, or with undefined when none came (then
   * the prompt in the terminal decides). From the page, the user is only told to look there.
   */
  askPermission(text: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean | undefined> {
    if (!this.approves) {
      this.permissionNotice();
      return Promise.resolve(undefined);
    }
    if (signal?.aborted) return Promise.resolve(undefined);
    const id = `approval_${++this.approvalIds}`;
    this.lastActivity = Date.now();
    return new Promise((resolve) => {
      const settle = (allow: boolean | undefined) => {
        if (!this.approvals.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', expire);
        const state = allow === undefined ? 'expired' : allow ? 'allowed' : 'denied';
        // That something was asked and how it ended. Never what.
        log('approval', { id, state });
        this.emit({ type: 'approval', id, text, state });
        if (this.asking?.id === id) {
          this.asking.cancel?.();
          this.asking = undefined;
        }
        resolve(allow);
        this.askByVoice();
      };
      const expire = () => settle(undefined);
      const timer = setTimeout(expire, timeoutMs);
      timer.unref();
      signal?.addEventListener('abort', expire, { once: true });
      this.approvals.set(id, { text, settle });
      this.emit({ type: 'approval', id, text, state: 'asked' });
      this.askByVoice();
    });
  }

  /** A button or a typed word. Without an id, it answers the oldest open question. */
  answerPermission(allow: boolean, id?: string): boolean {
    const entry = id ? this.approvals.get(id) : this.approvals.values().next().value;
    if (!entry) return false;
    this.lastActivity = Date.now();
    entry.settle(allow);
    return true;
  }

  get approvalsOpen() {
    return this.approvals.size;
  }

  /** One question at a time: a yes must not be taken for the wrong one. */
  private askByVoice() {
    const session = this.session;
    if (this.asking || !session || !this.front?.approves) return;
    const next = this.approvals.entries().next().value;
    if (!next) return;
    const [id, { text, settle }] = next;
    this.asking = { id };
    if (session.permission) this.asking.cancel = session.permission(text, (allow) => settle(allow));
    else {
      session.speak(
        `Claude Code is waiting for permission to do this: ${text}\nTell the user in their language, and that they can allow or deny it with the buttons in the chat.`,
      );
    }
  }

  // Keep a Stop/PostToolBatch hook in the interrupted turn from consuming the
  // request meant for its replacement. A failed or disconnected UI cannot lock it up.
  private steerUntil = 0;

  get steering() {
    return Date.now() < this.steerUntil;
  }

  steer(revision: number) {
    if (!this.queue.length || this.serial !== revision || this.steering) return false;
    this.steerUntil = Date.now() + 5000;
    return true;
  }

  get connected() {
    return !!this.session;
  }

  /** Whether the agent is inside `next`. */
  get awaited() {
    return !!this.waiter;
  }

  get agent(): AgentState {
    return this.state;
  }

  /**
   * The provider's content filter cut the call while the voice was speaking. The page calls back
   * by itself. Forget what was being said, so that the next call does not trip on it again, and
   * have the voice explain what happened.
   */
  private filtered() {
    for (let i = this.lines.length - 1; i >= 0 && this.lines[i]!.role === 'assistant'; i--) this.lines.pop();
    this.handedOver = Math.min(this.handedOver, this.lines.length);
    this.speaking = {};
    this.undelivered.push(
      "The call was cut off because the voice provider's content filter stopped the passage you were reading aloud. Tell the user that in one sentence, say that the text is on the page for them to read, and do not read or quote that passage again. Then ask what they want next.",
    );
  }

  /** The user moved the pace setting during a call: tell the voice, without reconnecting. */
  setPace(pace: Pace) {
    const session = this.session;
    if (!session) return;
    if (session.instruct) session.instruct(paceNote(pace));
    else session.note(paceNote(pace));
  }

  // ---- the user's side ----

  /** Starts a conversation, ending any other. Returns the SDP answer for `webrtc` voices. */
  async start(
    voice: Voice,
    options: Omit<ConnectOptions, 'history' | 'approves'>,
    front?: Front,
  ): Promise<string | undefined> {
    this.stop('replaced');
    const epoch = ++this.epoch;
    const live = <A extends unknown[]>(f: (...a: A) => void) => {
      return (...a: A) => {
        if (epoch === this.epoch) f(...a);
      };
    };
    // Work that is still running, or a result that waits, belongs to the old conversation however long ago it was.
    const pending = this.queue.length || this.open.size || this.undelivered.length;
    const resumes = pending || Date.now() - this.lastActivity < RESUME_WITHIN_MS;
    const history = resumes ? this.lines.slice(-RESUME_LINES).map((l) => ({ ...l })) : [];
    let isReady = false;
    const onReady = () => {
      if (!this.session || !isReady) return;
      this.emit({ type: 'ready' });
      this.emit({ type: 'agent', state: this.state });
      for (const text of this.undelivered.splice(0)) this.session.speak(text);
      this.askByVoice();
    };
    let said = { user: 0, assistant: 0 };
    const events: VoiceEvents = {
      ready: live(() => {
        log('voice.ready');
        isReady = true;
        onReady();
      }),
      transcript: live((role, delta) => {
        // Only that something was heard or said, and how much; never the words.
        if (!said[role]) log('voice.first_words', { role });
        said[role] += delta.length;
        this.heard(role, delta);
      }),
      task: live((id, request) => {
        log('voice.task', { id });
        this.add(id, 'voice', request);
      }),
      usage: live((seconds) => this.emit({ type: 'usage', seconds })),
      error: live((message) => {
        log('voice.error', { message });
        this.emit({ type: 'error', message });
      }),
      flush: live(() => this.emit({ type: 'flush' })),
      audio: live((pcm) => (front ? front.audio(pcm) : this.onAudio(pcm))),
      closed: live((reason) => {
        log('voice.closed', { reason, heard_chars: said.user, said_chars: said.assistant });
        said = { user: 0, assistant: 0 };
        if (reason === 'content') this.filtered();
        this.hungUp();
        this.epoch++;
        this.emit({ type: 'ended', reason });
      }),
    };
    const session = await voice.connect({ ...options, history, approves: !!front?.approves }, events);
    if (epoch !== this.epoch) {
      session.close(); // Hung up while connecting.
      return undefined;
    }
    this.session = session;
    this.front = front;
    this.language = options.language;
    this.lastActivity = Date.now();
    onReady();
    return session.answer;
  }

  /** The voice is gone. An open permission question stays, for the buttons, until it times out. */
  private hungUp() {
    this.session = undefined;
    this.front = undefined;
    this.asking = undefined;
  }

  stop(reason = 'closed') {
    this.dropEarly();
    this.epoch++;
    const session = this.session;
    this.hungUp();
    if (!session) return;
    session.close();
    this.emit({ type: 'ended', reason });
  }

  audioIn(pcm: Uint8Array) {
    this.session?.audioIn?.(pcm);
  }

  /** Typed in the page: for names, paths and links that are no fun to spell out loud. */
  type(text: string): string {
    this.session?.note(`The user typed this to the agent, which is handling it: ${text}`);
    const id = `typed_${++this.typed}`;
    this.add(id, 'typed', text);
    return id;
  }

  private heard(role: Line['role'], delta: string) {
    this.lastActivity = Date.now();
    const now = Date.now();
    let on = this.speaking[role];
    const at = on ? this.lines.indexOf(on.line) : -1;
    // People talk over each other: a "mm-hm" in the middle must not cut a sentence in two. Text
    // that follows a handover still starts a new line, so that it goes with the next task.
    const same = on && at >= this.handedOver && (at === this.lines.length - 1 || now - on.at < SAME_LINE_MS);
    if (on && same) {
      on.line.text += delta;
      on.at = now;
    } else {
      on = { line: { role, text: delta }, id: ++this.lineIds, at: now };
      this.speaking[role] = on;
      this.lines.push(on.line);
    }
    if (this.lines.length > MAX_LINES) {
      const cut = this.lines.length - MAX_LINES;
      this.lines.splice(0, cut);
      this.handedOver = Math.max(0, this.handedOver - cut);
    }
    this.emit({ type: 'transcript', role, delta, line: on.id });
    if (role === 'user' && this.frontDesk) {
      // More words: what the front began on is no longer the request.
      this.dropEarly();
      this.earlyTimer = setTimeout(() => this.startEarly(), FRONT_EARLY_MS);
      this.earlyTimer.unref();
    }
  }

  /** What the user said that no task has carried yet: the request in the making. */
  private unsaid(): string {
    return this.lines
      .slice(this.handedOver)
      .filter((l) => l.role === 'user')
      .map((l) => l.text.trim())
      .filter(Boolean)
      .join(' ');
  }

  private startEarly() {
    const said = this.unsaid();
    if (!said || !this.frontDesk) return;
    this.early = { said, run: this.runFront(this.lines.slice(-FRONT_LINES)) };
  }

  private dropEarly() {
    clearTimeout(this.earlyTimer);
    this.early?.run.abort.abort();
    this.early = undefined;
  }

  private runFront(lines: Line[]): FrontRun {
    const abort = new AbortController();
    const outcome = this.frontDesk!({ lines: lines.map((l) => ({ ...l })), language: this.language }, abort.signal);
    const run: FrontRun = { abort, started: Date.now(), outcome };
    // Nobody may be waiting for it yet.
    outcome.then(
      (result) => {
        run.result = result;
      },
      () => {},
    );
    return run;
  }

  private add(id: string, source: Task['source'], request?: string) {
    this.lastActivity = Date.now();
    const copy = (lines: Line[]) =>
      lines
        .map((l) => ({ ...l, text: l.text.trim() }))
        .filter((l) => l.text)
        .slice(-TASK_LINES)
        .map((l) => (l.text.length > TASK_LINE_CHARS ? { ...l, text: `${l.text.slice(0, TASK_LINE_CHARS)}…` } : l));
    const task: Task = {
      id,
      source,
      ...(request ? { request } : {}),
      conversation: copy(this.lines.slice(this.handedOver)),
    };
    this.handedOver = this.lines.length;
    this.timing.set(id, { asked: Date.now() });
    this.serial++;
    this.queue.push(task);
    this.report(task, 'sent');
    this.askFront(task);
    if (this.waiter) this.waiter(this.take()!);
    else if (this.state === 'away') {
      this.session?.speak(
        'Nobody is listening in the terminal right now. Tell the user to run the talk command of talk2agent there; the request is kept until then.',
        id,
      );
    }
  }

  // ---- the agent's side ----

  /** Waits for the user to ask for something. */
  next(signal: AbortSignal): Promise<Task | NoTask> {
    this.waiter?.('replaced'); // Only the latest call can be the one the agent is listening to.
    if (signal.aborted) return Promise.resolve('timeout');
    const queued = this.take();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const done = (outcome: Task | NoTask) => {
        signal.removeEventListener('abort', abort);
        this.waiter = undefined;
        this.updateAgent();
        resolve(outcome);
      };
      const abort = () => done('timeout');
      this.waiter = done;
      signal.addEventListener('abort', abort, { once: true });
      this.updateAgent();
    });
  }

  /** Requests that came in while the agent was busy. Taking them makes them the agent's. */
  drain(): Task[] {
    if (this.steering) return [];
    const tasks: Task[] = [];
    for (let t = this.take(); t; t = this.take()) tasks.push(t);
    return tasks;
  }

  /** Taken but not answered yet, oldest first. */
  unanswered(): string[] {
    return [...this.open.keys()];
  }

  progress(id: string | undefined, text: string, aloud: boolean) {
    this.lastActivity = Date.now();
    this.emit({ type: 'note', text });
    if (aloud) this.session?.speak(text, id);
    else this.session?.note(text, id);
  }

  /**
   * Hands the request to the fast front as well, without waiting for it. Whoever answers first is
   * heard; the agent is told what the front said, and decides whether that was all.
   */
  private askFront(task: Task) {
    // Without a call there is nobody to say it to: a request written to the bot is the agent's alone.
    if (!this.frontDesk || !this.session) return this.dropEarly();
    clearTimeout(this.earlyTimer);
    const asked = Date.now();
    // `add` has moved the mark already, so the words of this task are no longer "unsaid": compare with the task's own.
    const said = task.conversation
      .filter((l) => l.role === 'user')
      .map((l) => l.text)
      .join(' ');
    let run: FrontRun;
    if (task.source === 'voice' && this.early && this.early.said === said) {
      run = this.early.run;
      this.early = undefined;
    } else {
      this.dropEarly();
      const lines = this.lines.slice(-FRONT_LINES);
      if (task.source === 'typed' && task.request) lines.push({ role: 'user', text: task.request });
      run = this.runFront(lines);
    }
    this.fronts.set(task.id, run);
    // How long before the task the front was already at work.
    const lead_ms = asked - run.started;
    const ended = (outcome: Awaited<ReturnType<FrontDesk>>) => {
      // The agent was faster, or the task is gone.
      if (this.fronts.get(task.id) !== run || run.abort.signal.aborted) return;
      const ms = Date.now() - asked;
      if (!outcome.text) {
        this.fronts.delete(task.id);
        return log('front.passed', { id: task.id, ms, lead_ms, why: outcome.why, calls: outcome.calls });
      }
      log('front.answered', { id: task.id, ms, lead_ms, calls: outcome.calls, chars: outcome.text.length });
      run.answer = outcome.text;
      // Still waiting for the agent: it sees the answer with the task. Else it is told at its next step.
      if (this.queue.includes(task)) {
        task.front = outcome.text;
        run.told = true;
      } else this.frontNews.push({ task_id: task.id, said: outcome.text });
      this.say(task.id, outcome.text);
    };
    // An early run that is over already: now, so that the agent gets the answer with the task.
    if (run.result) return ended(run.result);
    run.outcome.then(ended).catch((e) => {
      if (this.fronts.get(task.id) === run) this.fronts.delete(task.id);
      if (!run.abort.signal.aborted) log('front.failed', { id: task.id, message: (e as Error).message });
    });
  }

  /** What the front said about tasks the agent is working on. Taking them tells the agent. */
  drainFront(): { task_id: string; said: string }[] {
    const news = this.frontNews.splice(0);
    for (const n of news) {
      const run = this.fronts.get(n.task_id);
      if (run) run.told = true;
    }
    return news;
  }

  private say(id: string | undefined, text: string, details?: string): boolean {
    this.emit({ type: 'result', text, ...(details ? { details } : {}) });
    if (this.session) {
      if (this.session.speakAnswer) this.session.speakAnswer(text);
      else this.session.speak(text, id);
      return true;
    }
    this.undelivered.push(text);
    return false;
  }

  /** Returns false when nobody is on the line; the user then hears it on coming back. */
  reply(id: string | undefined, text: string, details?: string): boolean {
    return this.answer(id, text, details).heard;
  }

  /**
   * The agent's answer to a task. `silent` closes the task without a word, for when the fast front
   * had said it all. An answer that crossed with the front's is held back, and the agent is told
   * what the front said: two answers to one question are one too many.
   */
  answer(id: string | undefined, text: string, details?: string, silent = false): Replied {
    this.lastActivity = Date.now();
    const task = id ? this.open.get(id) : undefined;
    const run = task ? this.fronts.get(task.id) : undefined;
    if (task) {
      this.fronts.delete(task.id);
      run?.abort.abort();
      const at = this.frontNews.findIndex((n) => n.task_id === task.id);
      if (at >= 0) this.frontNews.splice(at, 1);
    }
    // Silence is only for an answer the front gave: without one, nothing would have been said at all.
    const quiet = silent && (run?.answer !== undefined || task?.front !== undefined);
    const held = run?.answer !== undefined && !run.told && !quiet ? run.answer : undefined;
    if (task) {
      this.open.delete(task.id);
      this.report(task, 'done');
      const timing = this.timing.get(task.id);
      this.timing.delete(task.id);
      // How long the user waited, and how much of it was the agent's work. Never the words.
      if (timing) {
        const now = Date.now();
        log('task.answered', {
          id: task.id,
          waited_ms: now - timing.asked,
          queued_ms: (timing.taken ?? now) - timing.asked,
          work_ms: now - (timing.taken ?? now),
          chars: text.length,
          ...(run?.answer !== undefined ? { front: held !== undefined ? 'held' : quiet ? 'silent' : 'corrected' } : {}),
        });
      }
    }
    this.updateAgent();
    if (held !== undefined) return { heard: !!this.session, held };
    if (quiet || (!text.trim() && !details)) return { heard: !!this.session };
    return { heard: this.say(id, text, details) };
  }

  close() {
    clearInterval(this.idleTimer);
    clearTimeout(this.awayTimer);
    this.release();
    this.stop();
  }

  /** Ends the agent's wait for good: there is nothing left to listen to. */
  release() {
    this.steerUntil = 0;
    this.waiter?.('stopped');
  }

  private take(): Task | null {
    const task = this.queue.shift();
    if (!task) return null;
    this.steerUntil = 0;
    this.serial++;
    this.open.set(task.id, task);
    const timing = this.timing.get(task.id);
    if (timing) timing.taken = Date.now();
    this.report(task, 'taken');
    this.updateAgent();
    return task;
  }

  private report(task: Task, state: 'sent' | 'taken' | 'done') {
    const said = task.conversation.filter((l) => l.role === 'user').at(-1)?.text;
    this.emit({ type: 'task', id: task.id, text: task.request ?? said ?? '', state });
  }

  private updateAgent() {
    clearTimeout(this.awayTimer);
    if (this.open.size) return this.setAgent('working');
    if (this.waiter) return this.setAgent('listening');
    this.awayTimer = setTimeout(() => this.setAgent('away'), AWAY_AFTER_MS);
    this.awayTimer.unref();
  }

  private setAgent(state: AgentState) {
    if (state === this.state) return;
    this.state = state;
    this.emit({ type: 'agent', state });
  }

  private checkIdle() {
    // Long work is a good reason to be quiet, but not for ever.
    const limit = this.open.size || this.queue.length ? this.idleMs * 3 : this.idleMs;
    if (this.session && Date.now() - this.lastActivity > limit) this.stop('idle');
  }
}
