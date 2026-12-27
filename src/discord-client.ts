import { PassThrough } from 'node:stream';
import type { AudioPlayer, AudioResource, VoiceConnection } from '@discordjs/voice';
import type { Client } from 'discord.js';
import type { DiscordEvents, DiscordInfo, DiscordPort, Post } from './discord.js';
import { log } from './log.js';

/** View Channel, Send Messages, Read Message History, Connect, Speak, Use Voice Activity. */
const PERMISSIONS = 1024 + 2048 + 65536 + 1048576 + 2097152 + 33554432;
const READY_TIMEOUT_MS = 30_000;
const JOIN_TIMEOUT_MS = 20_000;
/** A second without speech ends the bot's turn at the microphone, so its ring goes out. */
const MISSED_FRAMES = 50;
const BUTTON_PREFIX = 't2a:';
/** `T2A_DISCORD_DEBUG=1` logs what the voice library reports about its connection. No speech. */
const DEBUG = process.env.T2A_DISCORD_DEBUG === '1';

type Lib = typeof import('discord.js');
type VoiceLib = typeof import('@discordjs/voice');

/**
 * The real Discord: a bot that logs in with `token`, and that listens to one user. The libraries
 * are optional dependencies and are loaded here, so that nobody without a bot pays for them.
 */
export function discordPort(token: string, user?: string): DiscordPort {
  return new Port(token, user);
}

class Port implements DiscordPort {
  private lib!: Lib;
  private voice!: VoiceLib;
  private client?: Client;
  private on!: DiscordEvents;
  private owner = '';
  private connection?: VoiceConnection;
  private channel?: string;
  private player?: AudioPlayer;
  private speech?: { stream: PassThrough; resource: AudioResource };
  private decoder?: { decode(packet: Buffer): Buffer };

  constructor(
    private readonly token: string,
    private readonly user?: string,
  ) {}

  async start(on: DiscordEvents): Promise<DiscordInfo> {
    this.on = on;
    try {
      this.lib = await import('discord.js');
      this.voice = await import('@discordjs/voice');
      this.decoder = await opusDecoder();
    } catch (e) {
      throw new Error(
        `The Discord libraries are missing (${(e as Error).message.split('\n')[0]}). Run "npm install" in the talk2agent folder; they are optional dependencies, and @discordjs/voice needs Node.js 22.12 or later.`,
      );
    }
    let reads = true;
    let client: Client;
    try {
      client = await this.login(true);
    } catch (e) {
      if (!/intent/i.test((e as Error).message)) throw e;
      // The Message Content intent is off in the developer portal. Direct messages, mentions and
      // buttons still work without it.
      reads = false;
      client = await this.login(false);
    }
    this.client = client;
    const application = await client.application!.fetch();
    const owner = application.owner;
    this.owner = this.user ?? (owner && 'ownerId' in owner ? (owner.ownerId ?? '') : (owner?.id ?? ''));
    if (!this.owner) throw new Error('Cannot tell who owns this bot. Set T2A_DISCORD_USER to your Discord user ID.');
    this.listen(client, reads);
    return {
      bot: client.user!.tag,
      owner: this.owner,
      servers: client.guilds.cache.size,
      invite: `https://discord.com/oauth2/authorize?client_id=${application.id}&scope=bot&permissions=${PERMISSIONS}`,
      reads,
    };
  }

  private async login(content: boolean): Promise<Client> {
    const { Client, GatewayIntentBits: I, Partials, Events } = this.lib;
    const client = new Client({
      intents: [
        I.Guilds,
        I.GuildVoiceStates,
        I.GuildMessages,
        I.DirectMessages,
        ...(content ? [I.MessageContent] : []),
      ],
      // Without this, direct messages in a channel the bot has not seen yet are dropped.
      partials: [Partials.Channel],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Discord did not answer in time')), READY_TIMEOUT_MS);
        const fail = (e: unknown) => {
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String((e as { message?: string })?.message ?? e)));
        };
        client.once(Events.ClientReady, () => {
          clearTimeout(timer);
          resolve();
        });
        client.once(Events.Error, fail);
        client.once(Events.ShardError, fail);
        client.login(this.token).catch(fail);
      });
    } catch (e) {
      void client.destroy().catch(() => {});
      const message = (e as Error).message;
      if (/token/i.test(message)) throw new Error('Discord refused the bot token. Check T2A_DISCORD_TOKEN.');
      throw e;
    }
    client.on(Events.Error, (e) => log('discord.error', { message: e.message }));
    return client;
  }

  private listen(client: Client, reads: boolean) {
    const { Events, MessageFlags } = this.lib;
    client.on(Events.VoiceStateUpdate, (_old, now) => {
      if (now.id === this.owner) this.on.voice(now.channelId);
    });
    client.on(Events.MessageCreate, (m) => {
      if (m.author.id !== this.owner) return;
      const direct = m.channel.isDMBased();
      const mentioned = !!client.user && m.mentions.users.has(client.user.id);
      // In a server, only the chat of the call, or a message that names the bot.
      if (!direct && !mentioned && !(reads && m.channelId === this.channel)) return;
      const text = m.content.replace(/<@!?\d+>/g, '').trim();
      if (text) this.on.text(text, direct ? undefined : m.channelId);
    });
    client.on(Events.InteractionCreate, (i) => {
      if (!i.isButton() || !i.customId.startsWith(BUTTON_PREFIX)) return;
      if (i.user.id !== this.owner) {
        void i
          .reply({ content: 'Only the owner of this bot can answer.', flags: MessageFlags.Ephemeral })
          .catch(() => {});
        return;
      }
      void i.deferUpdate().catch(() => {});
      this.on.button(i.customId.slice(BUTTON_PREFIX.length));
    });
  }

  where(): string | null {
    for (const guild of this.client?.guilds.cache.values() ?? []) {
      const channel = guild.voiceStates.cache.get(this.owner)?.channelId;
      if (channel) return channel;
    }
    return null;
  }

  async join(channelId: string): Promise<void> {
    const v = this.voice;
    const channel = await this.client!.channels.fetch(channelId);
    if (!channel?.isVoiceBased()) throw new Error('That is not a voice channel');
    this.leave();
    const connection = v.joinVoiceChannel({
      channelId,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
      debug: DEBUG,
    });
    if (DEBUG) {
      connection.on('debug', (message) => {
        // The handshake carries the session's token and key. They never go into the log.
        if (!/secret_key|"token"/.test(message)) log('discord.voice_debug', { message: message.slice(0, 300) });
      });
    }
    this.connection = connection;
    this.channel = channelId;
    connection.on('error', (e) => log('discord.voice_error', { message: e.message }));
    try {
      await v.entersState(connection, v.VoiceConnectionStatus.Ready, JOIN_TIMEOUT_MS);
    } catch {
      if (this.connection === connection) this.leave();
      throw new Error('Could not connect to the voice channel. The bot needs the Connect and Speak permissions there.');
    }
    if (this.connection !== connection) return;

    const player = v.createAudioPlayer({
      behaviors: { noSubscriber: v.NoSubscriberBehavior.Play, maxMissedFrames: MISSED_FRAMES },
    });
    this.player = player;
    connection.subscribe(player);
    player.on('error', (e) => log('discord.player_error', { message: e.message }));
    player.on('stateChange', (old, now) => {
      if (now.status !== v.AudioPlayerStatus.Idle || !('resource' in old)) return;
      // How long the bot spoke, and whether anybody was connected to hear it. Never what.
      log('discord.spoke', { ms: old.resource.playbackDuration, listeners: player.playable.length });
      if (this.speech?.resource === old.resource) this.speech = undefined;
    });

    // Only the owner's stream is ever subscribed to. Other people in the channel are not heard.
    const heard = connection.receiver.subscribe(this.owner, { end: { behavior: v.EndBehaviorType.Manual } });
    let bad = 0;
    heard.on('data', (packet: Buffer) => {
      try {
        this.on.audio(this.decoder!.decode(packet));
      } catch (e) {
        if (!bad++) log('discord.decode_error', { message: (e as Error).message });
      }
    });
    heard.on('error', (e) => log('discord.receive_error', { message: e.message }));

    connection.on('stateChange', (old, now) => {
      if (old.status !== now.status) log('discord.voice_state', { from: old.status, to: now.status });
      if (this.connection !== connection) return;
      if (now.status === v.VoiceConnectionStatus.Disconnected) {
        // Moved to another channel or a short network loss: Discord reconnects by itself. Otherwise give up.
        Promise.race([
          v.entersState(connection, v.VoiceConnectionStatus.Signalling, 5000),
          v.entersState(connection, v.VoiceConnectionStatus.Connecting, 5000),
        ]).catch(() => {
          if (this.connection === connection) connection.destroy();
        });
      } else if (now.status === v.VoiceConnectionStatus.Destroyed) {
        this.forget();
        this.on.lost('disconnected');
      }
    });
  }

  leave() {
    const connection = this.connection;
    this.forget();
    try {
      connection?.destroy();
    } catch {
      // Already gone.
    }
  }

  private forget() {
    this.speech?.stream.destroy();
    this.speech = undefined;
    this.player?.stop(true);
    this.player = undefined;
    this.connection = undefined;
    this.channel = undefined;
  }

  play(pcm: Buffer) {
    const player = this.player;
    if (!player) return;
    if (!this.speech) {
      // One resource per stretch of speech: an endless one would keep the bot's ring lit.
      const stream = new PassThrough({ highWaterMark: 1 << 22 });
      const resource = this.voice.createAudioResource(stream, { inputType: this.voice.StreamType.Raw });
      this.speech = { stream, resource };
      player.play(resource);
    }
    this.speech.stream.write(pcm);
  }

  flush() {
    this.speech?.stream.destroy();
    this.speech = undefined;
    this.player?.stop(true);
  }

  async post(channelId: string | undefined, post: Post): Promise<string | undefined> {
    const target = await this.target(channelId);
    if (!target) return undefined;
    const sent = await target.send({ content: post.text, components: this.rows(post), allowedMentions: { parse: [] } });
    return sent.id;
  }

  async edit(channelId: string | undefined, message: string, post: Post): Promise<void> {
    const target = await this.target(channelId);
    await target?.messages.edit(message, { content: post.text, components: this.rows(post) });
  }

  stop() {
    this.leave();
    const client = this.client;
    this.client = undefined;
    void client?.destroy().catch(() => {});
  }

  private async target(channelId: string | undefined) {
    const client = this.client;
    if (!client) return undefined;
    if (!channelId) return (await client.users.fetch(this.owner)).createDM();
    const channel = await client.channels.fetch(channelId);
    return channel?.isSendable() ? channel : undefined;
  }

  private rows(post: Post) {
    if (!post.buttons?.length) return [];
    const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = this.lib;
    const row = new ActionRowBuilder<import('discord.js').ButtonBuilder>();
    for (const b of post.buttons) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(BUTTON_PREFIX + b.id)
          .setLabel(b.label)
          .setStyle(b.kind === 'yes' ? ButtonStyle.Success : ButtonStyle.Danger),
      );
    }
    return [row];
  }
}

/** Discord sends 48 kHz stereo Opus. The native codec if it is installed, else the portable one. */
async function opusDecoder(): Promise<{ decode(packet: Buffer): Buffer }> {
  try {
    const native = '@discordjs/opus';
    const { OpusEncoder } = (await import(native)).default ?? (await import(native));
    return new OpusEncoder(48_000, 2);
  } catch {
    const { default: OpusScript } = await import('opusscript');
    const codec = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
    return { decode: (packet) => Buffer.from(codec.decode(packet)) };
  }
}
