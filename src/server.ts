import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';
import app from '../web/app.js';
import page from '../web/index.html';
import worklet from '../web/worklet.js';
import type { Hub } from './hub.js';
import { log } from './log.js';
import { toPace } from './prompt.js';
import type { Voice } from './voices/types.js';

const ASSETS: Record<string, [string, string]> = {
  '/': ['text/html; charset=utf-8', page],
  '/app.js': ['text/javascript; charset=utf-8', app],
  '/worklet.js': ['text/javascript; charset=utf-8', worklet],
};

/**
 * The page the user talks through. It only listens on this machine, and the WebSocket needs the
 * token from the URL, because whoever holds it can tell the agent what to do.
 */
export class TalkServer {
  private readonly token = randomBytes(16).toString('hex');
  private readonly http: Server;
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  private client?: WebSocket;

  constructor(
    private readonly hub: Hub,
    /** Asked each time, because keys can be set up while the page is open. */
    private readonly voices: () => Voice[],
    private readonly defaultVoice: () => string | undefined,
    private readonly endVoice: () => void,
  ) {
    this.http = createServer((req, res) => {
      const asset = ASSETS[new URL(req.url ?? '/', 'http://localhost').pathname];
      if (req.method !== 'GET' || !isLocal(req) || !asset) {
        res.writeHead(asset ? 403 : 404).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': asset[0],
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      res.end(asset[1]);
    });
    this.http.on('upgrade', (req, socket, head) => {
      if (!isLocal(req) || !this.authorized(req)) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      this.sockets.handleUpgrade(req, socket, head, (ws) => this.serve(ws));
    });
    hub.onEvent = (e) => {
      if (e.type === 'ended') this.offer = undefined;
      this.send(e);
    };
    hub.onAudio = (pcm) => {
      // A stalled tab must not pile up speech in memory.
      if (this.client && this.client.bufferedAmount < 1 << 20) this.client.send(pcm);
    };
  }

  private offer?: { turn: string; revision: number; token: string; requested: boolean; expires: number };

  // Never interrupt a different turn or a changed queue, even after a delayed click.
  pollSteer(turn: string) {
    const { queued, revision } = this.hub.backlog;
    const now = Date.now();
    const offer = this.offer;
    if (!this.client || !turn || !queued || this.hub.steering) {
      if (offer) this.send({ type: 'steer', token: null });
      this.offer = undefined;
    } else if (offer && offer.turn === turn && offer.revision === revision && offer.expires > now) {
      if (offer.requested) {
        this.offer = undefined;
        this.send({ type: 'steer', token: null });
        return this.hub.steer(revision);
      }
      offer.expires = now + 4000;
    } else {
      const token = randomBytes(16).toString('hex');
      this.offer = { turn, revision, token, requested: false, expires: now + 4000 };
      this.send({ type: 'steer', token, queued });
    }
    return false;
  }

  get pageOpen() {
    return !!this.client;
  }

  get url() {
    return `http://localhost:${(this.http.address() as AddressInfo).port}/?t=${this.token}`;
  }

  /** Uses the next free port, since several agents can be talked to at the same time. */
  async listen(port: number): Promise<void> {
    for (let p = port; ; p++) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.http.once('error', reject);
          this.http.listen(p, '127.0.0.1', () => {
            this.http.off('error', reject);
            resolve();
          });
        });
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || p >= port + 50) throw e;
      }
    }
  }

  close() {
    this.client?.terminate();
    this.client = undefined;
    this.http.close();
  }

  /** Ends the page's own call. One that came through Discord is not the page's to end. */
  private hangUp(reason?: string) {
    if (!this.hub.elsewhere) this.hub.stop(reason);
  }

  private authorized(req: IncomingMessage): boolean {
    const given = Buffer.from(new URL(req.url ?? '/', 'http://localhost').searchParams.get('t') ?? '');
    const token = Buffer.from(this.token);
    return given.length === token.length && timingSafeEqual(given, token);
  }

  private send(message: object) {
    this.client?.send(JSON.stringify(message));
  }

  private serve(ws: WebSocket) {
    // One page at a time: two microphones would talk over each other.
    const old = this.client;
    this.client = ws;
    this.offer = undefined;
    log('page.open', { replaced: !!old });
    if (old) {
      this.hangUp('replaced');
      old.close(4001, 'opened elsewhere');
    }
    ws.on('message', (data, isBinary) => {
      if (this.client !== ws) return;
      if (isBinary) return this.hub.audioIn(data as Buffer);
      void this.handle(String(data));
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (this.client !== ws) return;
      log('page.closed');
      this.offer = undefined;
      this.client = undefined;
      // Closing the tab hangs up. Otherwise the provider would keep charging.
      this.hangUp();
    });
    this.hello();
  }

  /** Tells the page which voices there are. Sent again when that changes. */
  hello() {
    this.send({
      type: 'hello',
      agent: this.hub.agent,
      voice: this.defaultVoice(),
      voices: this.voices().map((v) => ({
        id: v.id,
        label: v.label,
        transport: v.transport,
        speakers: v.speakers,
        pace: !!v.pace,
        unavailable: v.unavailable(),
      })),
    });
  }

  private async handle(raw: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type === 'log') {
      // What the page sees of the microphone and the connection. Short, and no speech.
      log(`page.${String(m.event).slice(0, 40)}`, { data: JSON.stringify(m.data ?? null).slice(0, 400) });
      return;
    }
    if (m.type === 'end') return this.endVoice();
    if (m.type === 'steer') {
      if (this.offer && this.offer.token === m.token) this.offer.requested = true;
      return;
    }
    if (m.type === 'stop') {
      log('page.stop');
      this.offer = undefined;
      return this.hangUp();
    }
    if (m.type === 'typed') {
      const text = String(m.text ?? '').trim();
      if (text) this.hub.type(text);
      return;
    }
    if (m.type === 'pace') {
      log('call.pace', { pace: toPace(m.pace) });
      this.hub.setPace(toPace(m.pace));
      return;
    }
    if (m.type !== 'start') return;
    log('call.start', {
      voice: m.voice,
      language: m.language,
      speaker: m.speaker,
      pace: toPace(m.pace),
      offer: typeof m.sdp === 'string' ? m.sdp.length : 0,
    });
    try {
      const voice = this.voices().find((v) => v.id === m.voice);
      if (!voice) throw new Error('Unknown voice');
      const why = voice.unavailable();
      if (why) throw new Error(`${voice.label} ${why}`);
      const answer = await this.hub.start(voice, {
        language: /^[a-z]{2,3}$/.test(String(m.language)) ? String(m.language) : 'en',
        speaker: typeof m.speaker === 'string' ? m.speaker : undefined,
        pace: toPace(m.pace),
        sdp: typeof m.sdp === 'string' ? m.sdp : undefined,
      });
      log('call.connected', { answer: answer?.length ?? 0 });
      if (answer) this.send({ type: 'answer', sdp: answer });
    } catch (e) {
      log('call.failed', { message: (e as Error).message });
      this.send({ type: 'error', message: (e as Error).message });
      this.send({ type: 'ended', reason: 'failed' });
    }
  }
}

/**
 * Keeps other websites out. Checking the host name stops DNS rebinding; the port is left open
 * because an SSH tunnel may use a different one.
 */
function isLocal(req: IncomingMessage): boolean {
  const { host, origin } = req.headers;
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return false;
  return !origin || origin === `http://${host}`;
}
