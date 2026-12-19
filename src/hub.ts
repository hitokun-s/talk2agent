import { log } from './log.js';
import type { ConnectOptions, Line, Voice, VoiceEvents, VoiceSession } from './voices/types.js';

export interface Task {
  id: string;
  /** What to do, when the voice (or the keyboard) put it into words. */
  request?: string;
  source: 'voice' | 'typed';
  /** What was said since the previous task, oldest first. Comes from speech recognition. */
  conversation: Line[];
  /** The few lines before that, for context. */
  before: Line[];
}

/** Why a wait ended without a task. */
export type NoTask = 'timeout' | 'replaced' | 'stopped';

/** Whether somebody will pick up what the user asks for. */
export type AgentState = 'away' | 'listening' | 'working';

export type HubEvent =
  | { type: 'ready' }
  | { type: 'transcript'; role: Line['role']; delta: string }
  | { type: 'task'; id: string; text: string; state: 'sent' | 'taken' | 'done' }
  | { type: 'note'; text: string }
  | { type: 'result'; text: string; details?: string }
  | { type: 'agent'; state: AgentState }
  | { type: 'usage'; seconds: number }
  | { type: 'error'; message: string }
  | { type: 'ended'; reason: string }
  | { type: 'flush' };

const BEFORE_LINES = 6;
const RESUME_LINES = 12;
const MAX_LINES = 400;
/** The agent is between two calls for a moment; do not report it as gone right away. */
const AWAY_AFTER_MS = 5000;

/**
 * Joins one spoken conversation to one agent. It outlives the conversation: the user can hang up
 * and come back while the agent works, and hears the result then.
 */
export class Hub {
  onEvent: (e: HubEvent) => void = () => {};
  onAudio: (pcm: Uint8Array) => void = () => {};

  private session?: VoiceSession;
  /** Counts conversations, so that a late event from an old one is ignored. */
  private epoch = 0;
  private lines: Line[] = [];
  private handedOver = 0;
  private readonly queue: Task[] = [];
  private readonly open = new Map<string, Task>();
  private waiter?: (outcome: Task | NoTask) => void;
  private readonly undelivered: string[] = [];
  private typed = 0;
  private awayTimer?: NodeJS.Timeout;
  private state: AgentState = 'away';
  private lastActivity = Date.now();
  private readonly idleTimer: NodeJS.Timeout;

  constructor(private readonly idleMs: number) {
    this.idleTimer = setInterval(() => this.checkIdle(), 10_000);
    this.idleTimer.unref();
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

  // ---- the user's side ----

  /** Starts a conversation, ending any other. Returns the SDP answer for `webrtc` voices. */
  async start(voice: Voice, options: Omit<ConnectOptions, 'history'>): Promise<string | undefined> {
    this.stop('replaced');
    const epoch = ++this.epoch;
    const live = <A extends unknown[]>(f: (...a: A) => void) => {
      return (...a: A) => {
        if (epoch === this.epoch) f(...a);
      };
    };
    const history = this.lines.slice(-RESUME_LINES).map((l) => ({ ...l }));
    let isReady = false;
    const onReady = () => {
      if (!this.session || !isReady) return;
      this.onEvent({ type: 'ready' });
      this.onEvent({ type: 'agent', state: this.state });
      for (const text of this.undelivered.splice(0)) this.session.speak(text);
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
      usage: live((seconds) => this.onEvent({ type: 'usage', seconds })),
      error: live((message) => {
        log('voice.error', { message });
        this.onEvent({ type: 'error', message });
      }),
      flush: live(() => this.onEvent({ type: 'flush' })),
      audio: live((pcm) => this.onAudio(pcm)),
      closed: live((reason) => {
        log('voice.closed', { reason, heard_chars: said.user, said_chars: said.assistant });
        said = { user: 0, assistant: 0 };
        this.session = undefined;
        this.epoch++;
        this.onEvent({ type: 'ended', reason });
      }),
    };
    const session = await voice.connect({ ...options, history }, events);
    if (epoch !== this.epoch) {
      session.close(); // Hung up while connecting.
      return undefined;
    }
    this.session = session;
    this.lastActivity = Date.now();
    onReady();
    return session.answer;
  }

  stop(reason = 'closed') {
    this.epoch++;
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    session.close();
    this.onEvent({ type: 'ended', reason });
  }

  audioIn(pcm: Uint8Array) {
    this.session?.audioIn?.(pcm);
  }

  /** Typed in the page: for names, paths and links that are no fun to spell out loud. */
  type(text: string) {
    this.session?.note(`The user typed this to the agent, which is handling it: ${text}`);
    this.add(`typed_${++this.typed}`, 'typed', text);
  }

  private heard(role: Line['role'], delta: string) {
    this.lastActivity = Date.now();
    const last = this.lines.at(-1);
    // Text that follows a handover starts a new line, so that it goes with the next task.
    if (last?.role === role && this.lines.length > this.handedOver) last.text += delta;
    else this.lines.push({ role, text: delta });
    if (this.lines.length > MAX_LINES) {
      const cut = this.lines.length - MAX_LINES;
      this.lines.splice(0, cut);
      this.handedOver = Math.max(0, this.handedOver - cut);
    }
    this.onEvent({ type: 'transcript', role, delta });
  }

  private add(id: string, source: Task['source'], request?: string) {
    this.lastActivity = Date.now();
    const copy = (lines: Line[]) => lines.map((l) => ({ ...l, text: l.text.trim() }));
    const task: Task = {
      id,
      source,
      ...(request ? { request } : {}),
      conversation: copy(this.lines.slice(this.handedOver)),
      before: copy(this.lines.slice(Math.max(0, this.handedOver - BEFORE_LINES), this.handedOver)),
    };
    this.handedOver = this.lines.length;
    this.queue.push(task);
    this.report(task, 'sent');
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
    this.onEvent({ type: 'note', text });
    if (aloud) this.session?.speak(text, id);
    else this.session?.note(text, id);
  }

  /** Returns false when nobody is on the line; the user then hears it on coming back. */
  reply(id: string | undefined, text: string, details?: string): boolean {
    this.lastActivity = Date.now();
    const task = id ? this.open.get(id) : undefined;
    if (task) {
      this.open.delete(task.id);
      this.report(task, 'done');
    }
    this.onEvent({ type: 'result', text, ...(details ? { details } : {}) });
    this.updateAgent();
    if (this.session) {
      this.session.speak(text, id);
      return true;
    }
    this.undelivered.push(text);
    return false;
  }

  close() {
    clearInterval(this.idleTimer);
    clearTimeout(this.awayTimer);
    this.release();
    this.stop();
  }

  /** Ends the agent's wait for good: there is nothing left to listen to. */
  release() {
    this.waiter?.('stopped');
  }

  private take(): Task | null {
    const task = this.queue.shift();
    if (!task) return null;
    this.open.set(task.id, task);
    this.report(task, 'taken');
    this.updateAgent();
    return task;
  }

  private report(task: Task, state: 'sent' | 'taken' | 'done') {
    const said = task.conversation.filter((l) => l.role === 'user').at(-1)?.text;
    this.onEvent({ type: 'task', id: task.id, text: task.request ?? said ?? '', state });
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
    this.onEvent({ type: 'agent', state });
  }

  private checkIdle() {
    // Long work is a good reason to be quiet, but not for ever.
    const limit = this.open.size || this.queue.length ? this.idleMs * 3 : this.idleMs;
    if (this.session && Date.now() - this.lastActivity > limit) this.stop('idle');
  }
}
