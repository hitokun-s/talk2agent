import { decode, encode } from '@msgpack/msgpack';
import WebSocket from 'ws';
import { SAMPLE_RATE } from './types.js';

const URL = 'wss://api.fish.audio/v1/duplex/converse';
const FRAME_MS = 20;
const FRAME_BYTES = (SAMPLE_RATE * 2 * FRAME_MS) / 1000;
/** Microphone audio held while the network or the event loop stalls. Older audio is dropped. */
const MAX_QUEUE_BYTES = SAMPLE_RATE * 2;

// biome-ignore lint/suspicious/noExplicitAny: the events are checked where they are used
export type FishEvent = { type: string } & Record<string, any>;

export interface FishSocketOptions {
  key: string;
  language: string;
  voice?: string;
  onEvent(event: FishEvent): void;
  /** `code` is the WebSocket close code, or the HTTP status when the upgrade was refused. */
  onClose(code: number, detail: string): void;
  open?(url: string, headers: Record<string, string>): WebSocket;
}

/**
 * One Fish Audio Duplex connection: MessagePack frames, and a steady 20 ms clock of caller audio.
 * The service measures time by the audio it receives, so silence has to be sent as well.
 */
export class FishSocket {
  private readonly ws: WebSocket;
  private queue = Buffer.alloc(0);
  private clock?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly o: FishSocketOptions) {
    const open = o.open ?? ((url, headers) => new WebSocket(url, { headers }));
    this.ws = open(URL, { Authorization: `Bearer ${o.key}` });
    this.ws.on('open', () =>
      this.send({
        type: 'session.start',
        language: o.language,
        ...(o.voice ? { voice: { reference_id: o.voice } } : {}),
        audio: { encoding: 'pcm_s16le', sample_rate: SAMPLE_RATE, output_sample_rate: SAMPLE_RATE },
        turns: { eager: true, speech_started: true },
        playback: { delay_ms: 150 },
      }),
    );
    this.ws.on('message', (raw, isBinary) => {
      if (!isBinary) return;
      const event = decode(raw as Buffer) as FishEvent;
      if (event.type === 'session.started') this.startClock();
      o.onEvent(event);
    });
    this.ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        this.finish(res.statusCode ?? 0, body.slice(0, 300));
        this.ws.terminate();
      });
    });
    this.ws.on('error', (e) => this.finish(0, e.message));
    this.ws.on('close', (code, why) => this.finish(code, String(why)));
  }

  audioIn(pcm: Uint8Array) {
    this.queue = Buffer.concat([this.queue, pcm]);
    if (this.queue.length > MAX_QUEUE_BYTES) this.queue = this.queue.subarray(-MAX_QUEUE_BYTES);
  }

  say(reply_id: string, text: string, o: { for?: string; flush?: boolean; last?: boolean } = {}) {
    this.send({ type: 'reply.text', reply_id, text, ...o });
  }

  cancel(reply_id: string) {
    this.send({ type: 'reply.cancel', reply_id });
  }

  close() {
    this.closed = true;
    clearInterval(this.clock);
    this.ws.close(1000);
  }

  private send(frame: Record<string, unknown>) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(encode(frame));
  }

  private startClock() {
    const silence = new Uint8Array(FRAME_BYTES);
    const start = performance.now();
    let sent = 0;
    this.clock = setInterval(() => {
      // Timers run late; send as many frames as real time asks for, or the session clock drifts.
      let due = Math.floor((performance.now() - start) / FRAME_MS) - sent;
      if (due > 50) {
        sent += due - 50; // The process was asleep. Do not flood the service with the gap.
        due = 50;
      }
      for (; due > 0; due--, sent++) {
        let data = silence;
        if (this.queue.length >= FRAME_BYTES) {
          data = Uint8Array.from(this.queue.subarray(0, FRAME_BYTES));
          this.queue = this.queue.subarray(FRAME_BYTES);
        }
        this.send({ type: 'audio', data });
      }
    }, FRAME_MS);
  }

  private finish(code: number, detail: string) {
    clearInterval(this.clock);
    if (this.closed) return;
    this.closed = true;
    this.o.onClose(code, detail);
  }
}
