/**
 * The seam between a voice and everything else.
 *
 * A voice holds the spoken conversation. When the user asks for real work it raises a task; the
 * agent's answer comes back through `reply`. How a voice decides that, and how it speaks, is its own
 * business: GPT-Live raises delegations, Fish Audio Live needs a small LLM, a Realtime-style model
 * would use a function call.
 */
export type Role = 'user' | 'assistant';
export interface Line {
  role: Role;
  text: string;
}

export interface Speaker {
  id: string;
  name: string;
  kind: 'f' | 'm';
}

export interface VoiceEvents {
  /** The user can start talking. */
  ready(): void;
  /** Text to append to what `role` is currently saying. */
  transcript(role: Role, delta: string): void;
  /**
   * The user wants something from the agent. `request` is the voice's own wording, if it has one;
   * the agent always gets the transcript too.
   */
  task(id: string, request?: string): void;
  /** Voice-seconds billed so far, when the provider reports them. */
  usage(seconds: number): void;
  error(message: string): void;
  /** The conversation is over. Called at most once, and nothing follows it. */
  closed(reason: string): void;
  /** `pcm` transport only: speech to play, 24 kHz mono s16le. */
  audio(pcm: Uint8Array): void;
  /** `pcm` transport only: the user interrupted, so drop what is queued for playback. */
  flush(): void;
}

export interface ConnectOptions {
  /** BCP-47 primary tag, such as `en` or `ja`. */
  language: string;
  /** One of `Voice.speakers` for that language. */
  speaker?: string;
  /** How fast to talk. Only voices with `pace: true` can follow it. */
  pace?: import('../prompt.js').Pace;
  /** What was said before, when the user hangs up and comes back. */
  history: Line[];
  /**
   * The user may answer Claude Code's permission prompts by voice in this call. They chose that
   * for calls from where there is no terminal to look at.
   */
  approves?: boolean;
  /** `webrtc` transport only: the browser's SDP offer. */
  sdp?: string;
}

export interface VoiceSession {
  /** `webrtc` transport only: the SDP answer for the browser. */
  answer?: string;
  /** `pcm` transport only: microphone audio, 24 kHz mono s16le. */
  audioIn?(pcm: Uint8Array): void;
  /** Something the voice should know but not say. */
  note(text: string, taskId?: string): void;
  /** A standing instruction for the rest of the call, where the voice can take one. */
  instruct?(text: string): void;
  /** Something the voice should tell the user, in its own words. */
  speak(text: string, taskId?: string): void;
  /**
   * Asks the user whether Claude Code may do `text`, and calls `answer` with their yes or no.
   * Returns how to take the question back when it was settled elsewhere. Only called when the
   * call was connected with `approves`.
   */
  permission?(text: string, answer: (allow: boolean) => void): () => void;
  /** Already written for speech by the agent. Never use this for system instructions. */
  speakAnswer?(text: string): void;
  close(): void;
}

export interface Voice {
  id: string;
  label: string;
  /** `webrtc`: the browser talks to the provider. `pcm`: audio goes through this process. */
  transport: 'webrtc' | 'pcm';
  /** Who can speak, by language. The first is the default. */
  speakers: Record<string, Speaker[]>;
  /** Whether the voice can talk faster or slower when told to. */
  pace?: boolean;
  /** Why this voice cannot be used right now, or null. */
  unavailable(): string | null;
  connect(options: ConnectOptions, events: VoiceEvents): Promise<VoiceSession>;
}

export const SAMPLE_RATE = 24_000;
