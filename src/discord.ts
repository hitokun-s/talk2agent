import { Downsampler, SilenceGate, Upsampler } from './audio.js';
import type { Hub, HubEvent } from './hub.js';
import { log } from './log.js';
import type { Pace } from './prompt.js';
import type { Voice } from './voices/types.js';

export interface Button {
  id: string;
  label: string;
  kind: 'yes' | 'no';
}

export interface Post {
  text: string;
  buttons?: Button[];
}

export interface DiscordInfo {
  /** The bot's name, as the user sees it. */
  bot: string;
  /** The one user the bot listens to. */
  owner: string;
  servers: number;
  /** Where the owner adds the bot to a server. */
  invite: string;
  /** Whether the bot may read messages that do not mention it (the Message Content intent). */
  reads: boolean;
}

/** What Discord tells the front. Only ever about the owner: nobody else is listened to. */
export interface DiscordEvents {
  /** The voice channel the owner is in now, or null. Sent on every change of their voice state. */
  voice(channel: string | null): void;
  /** The owner's speech, 48 kHz stereo s16le. */
  audio(pcm: Buffer): void;
  /** Something the owner wrote: in a direct message (no channel), or where the bot may read. */
  text(text: string, channel: string | undefined): void;
  button(id: string): void;
  /** The voice connection dropped and did not come back. */
  lost(reason: string): void;
}

/** What the front needs from Discord. `discord-client.ts` does it for real; tests fake it. */
export interface DiscordPort {
  start(on: DiscordEvents): Promise<DiscordInfo>;
  /** The voice channel the owner is in, if any. */
  where(): string | null;
  join(channel: string): Promise<void>;
  leave(): void;
  /** 48 kHz stereo s16le. */
  play(pcm: Buffer): void;
  /** Drops speech that has not been played yet. */
  flush(): void;
  /** Without a channel, a direct message to the owner. Resolves with the message's id. */
  post(channel: string | undefined, post: Post): Promise<string | undefined>;
  edit(channel: string | undefined, message: string, post: Post): Promise<void>;
  stop(): void;
}

export interface CallOptions {
  language: string;
  speaker?: string;
  pace?: Pace;
}

const TEXT = {
  en: {
    allow: 'Allow',
    deny: 'Deny',
    asks: 'Claude Code asks for permission',
    allowed: 'Allowed.',
    denied: 'Denied.',
    expired: 'No answer. The question is still open in the terminal.',
    away: 'Nobody is listening in the terminal right now. Run /t2a:talk there; the request is kept until then.',
    failed: 'The call could not start',
    idle: 'Hung up after a long silence. Mute and unmute, or write here, to call again.',
    over: 'The call ended',
  },
  ja: {
    allow: '許可',
    deny: '拒否',
    asks: 'Claude Code が許可を求めています',
    allowed: '許可しました。',
    denied: '拒否しました。',
    expired: '返事がありませんでした。ターミナルの確認はまだ開いています。',
    away: '今はターミナルで誰も聞いていません。そちらで /t2a:talk を実行してください。依頼はそれまで預かります。',
    failed: '通話を始められませんでした',
    idle: 'しばらく無音だったので通話を切りました。ミュートを切り替えるか、ここに書くとまた掛けます。',
    over: '通話が終わりました',
  },
};

/** Discord refuses messages over 2,000 characters. */
const MAX_POST = 1900;

const YES =
  /^(はい|うん|ええ|いい(よ|です)?|お願い(します)?|どうぞ|許可(する|します)?|ok(ay)?|yes|y|allow)[\s。、.!！]*$/i;
const NO = /^(いいえ|いや|だめ|ダメ|やめて|拒否(する|します)?|キャンセル|no|n|deny|cancel)[\s。、.!！]*$/i;

/** A written answer to a permission question. Anything longer than one word is a request instead. */
export function yesNo(text: string): boolean | undefined {
  const t = text.trim();
  return YES.test(t) ? true : NO.test(t) ? false : undefined;
}

/**
 * Talking through Discord: the owner joins a voice channel and the bot joins it, listens to them
 * alone, and speaks. What they write in that channel or in a direct message is a typed request,
 * results are written back, and permission prompts come with buttons. The agent stays where it is.
 */
export class DiscordFront {
  info?: DiscordInfo;
  /** The voice channel the bot is in, or on its way into. */
  private channel?: string;
  /** Where to write: the channel the user last used. Undefined is a direct message. */
  private place?: string;
  private inCall = false;
  /** Counts changes of channel, so that a slow join does not start a call nobody waits for. */
  private turn = 0;
  private readonly down = new Downsampler();
  private readonly up = new Upsampler();
  private readonly gate = new SilenceGate();
  /** Typed here and not answered yet: their results belong here even without a call. */
  private readonly mine = new Set<string>();
  private owed = false;
  private readonly asked = new Map<string, { place: string | undefined; message: Promise<string | undefined> }>();
  private unlisten?: () => void;

  constructor(
    private readonly hub: Hub,
    private readonly port: DiscordPort,
    /** A voice whose audio can pass through this process, or why there is none. */
    private readonly voice: () => Voice | string,
    private readonly options: () => CallOptions,
  ) {}

  async start(): Promise<DiscordInfo> {
    this.info = await this.port.start({
      voice: (channel) => void this.moved(channel),
      audio: (pcm) => {
        if (this.inCall) this.hub.audioIn(this.down.push(pcm));
      },
      text: (text, channel) => this.wrote(text, channel),
      button: (id) => this.pressed(id),
      lost: (reason) => this.lost(reason),
    });
    this.hub.approver = true;
    this.unlisten = this.hub.listen((e) => this.event(e));
    log('discord.ready', { servers: this.info.servers, reads: this.info.reads });
    const channel = this.port.where();
    if (channel) void this.moved(channel);
    return this.info;
  }

  stop() {
    this.unlisten?.();
    this.unlisten = undefined;
    this.hub.approver = false;
    this.turn++;
    if (this.inCall) {
      this.inCall = false;
      this.hub.stop();
    }
    this.channel = undefined;
    this.port.stop();
  }

  private get t() {
    return this.options().language === 'ja' ? TEXT.ja : TEXT.en;
  }

  private async moved(channel: string | null) {
    if (channel && channel === this.channel) return;
    const turn = ++this.turn;
    if (this.inCall) {
      this.inCall = false;
      this.hub.stop();
    }
    if (!channel) {
      if (this.channel) this.port.leave();
      this.channel = undefined;
      log('discord.left');
      return;
    }
    this.channel = channel;
    this.place = channel;
    try {
      await this.port.join(channel);
      if (turn !== this.turn) return;
      await this.call();
      if (turn !== this.turn) return;
      log('discord.call');
    } catch (e) {
      if (turn !== this.turn) return;
      log('discord.call_failed', { message: (e as Error).message });
      this.channel = undefined;
      this.port.leave();
      this.write(`⚠️ ${this.t.failed}: ${(e as Error).message}`);
    }
  }

  private async call() {
    const voice = this.voice();
    if (typeof voice === 'string') throw new Error(voice);
    this.up.reset();
    this.gate.reset();
    await this.hub.start(voice, this.options(), {
      audio: (pcm) => {
        if (this.gate.pass(pcm)) this.port.play(this.up.push(pcm));
      },
      approves: true,
    });
    this.inCall = true;
  }

  private wrote(text: string, channel: string | undefined) {
    this.place = channel;
    const answer = this.hub.approvalsOpen ? yesNo(text) : undefined;
    if (answer !== undefined && this.hub.answerPermission(answer)) return;
    this.mine.add(this.hub.type(text));
    if (!this.inCall) {
      if (this.hub.agent === 'away') this.write(this.t.away);
      // Writing is also how to call again after the bot hung up.
      const voice = this.channel ? null : this.port.where();
      if (voice) {
        void this.moved(voice).then(() => {
          this.place = channel;
        });
      }
    }
  }

  private pressed(id: string) {
    const [answer, approval] = id.split(':');
    if (approval && (answer === 'allow' || answer === 'deny')) this.hub.answerPermission(answer === 'allow', approval);
  }

  private lost(reason: string) {
    log('discord.voice_lost', { reason });
    this.turn++;
    this.channel = undefined;
    if (!this.inCall) return;
    this.inCall = false;
    this.hub.stop();
  }

  private event(e: HubEvent) {
    switch (e.type) {
      case 'flush':
        if (!this.inCall) return;
        this.gate.reset();
        this.port.flush();
        return;
      case 'task':
        if (e.state === 'done' && this.mine.delete(e.id)) this.owed = true;
        return;
      case 'result':
        // A talk through the page is none of Discord's business.
        if (!this.inCall && !this.owed) return;
        this.owed = false;
        this.write(e.text);
        if (e.details) this.write(e.details, true);
        return;
      case 'note':
        if (this.inCall) this.write(`-# ${e.text.replaceAll('\n', ' ')}`);
        return;
      case 'error':
        if (this.inCall) this.write(`⚠️ ${e.message}`);
        return;
      case 'approval':
        return this.approval(e);
      case 'ended':
        return this.ended(e.reason);
    }
  }

  private approval(e: Extract<HubEvent, { type: 'approval' }>) {
    const t = this.t;
    const body = `**${t.asks}**\n${fence(e.text)}`;
    if (e.state === 'asked') {
      const place = this.place;
      const message = this.port
        .post(place, {
          text: body,
          buttons: [
            { id: `allow:${e.id}`, label: t.allow, kind: 'yes' },
            { id: `deny:${e.id}`, label: t.deny, kind: 'no' },
          ],
        })
        .catch((error) => {
          log('discord.post_failed', { message: (error as Error).message });
          return undefined;
        });
      this.asked.set(e.id, { place, message });
      return;
    }
    const asked = this.asked.get(e.id);
    this.asked.delete(e.id);
    if (!asked) return;
    const outcome =
      e.state === 'allowed' ? `✅ ${t.allowed}` : e.state === 'denied' ? `⛔ ${t.denied}` : `⌛ ${t.expired}`;
    void asked.message
      .then((id) => (id ? this.port.edit(asked.place, id, { text: `${body}\n${outcome}` }) : undefined))
      .catch(() => {});
  }

  /** The call ended without the user leaving: the voice gave up, or a call from the page took over. */
  private ended(reason: string) {
    if (!this.inCall) return;
    this.inCall = false;
    log('discord.ended', { reason });
    if (reason === 'content') {
      // The provider's filter cut the call. The page calls back by itself; so does this.
      const turn = ++this.turn;
      void this.call().catch((e) => {
        if (turn !== this.turn) return;
        this.channel = undefined;
        this.port.leave();
        this.write(`⚠️ ${this.t.failed}: ${(e as Error).message}`);
      });
      return;
    }
    this.turn++;
    this.channel = undefined;
    this.port.leave();
    this.write(reason === 'idle' ? this.t.idle : `${this.t.over} (${reason}).`);
  }

  private write(text: string, code = false) {
    const place = this.place;
    for (const part of split(text, code ? MAX_POST - 8 : MAX_POST)) {
      this.port.post(place, { text: code ? fence(part) : part }).catch((e) => {
        log('discord.post_failed', { message: (e as Error).message });
      });
    }
  }
}

function fence(text: string): string {
  return `\`\`\`\n${text.replaceAll('```', "'''")}\n\`\`\``;
}

/** Cuts at line ends where it can. */
export function split(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const at = rest.lastIndexOf('\n', max);
    const cut = at > max / 2 ? at : max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out;
}
