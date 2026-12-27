/**
 * Between the voices' audio (24 kHz mono) and Discord's (48 kHz stereo), both s16le. Speech only,
 * so the cheapest filters that do not alias audibly: a four-sample average down, a line up.
 */

/** 48 kHz stereo to 24 kHz mono. Keeps what does not fill a sample yet for the next call. */
export class Downsampler {
  private rest = Buffer.alloc(0);

  push(pcm: Uint8Array): Buffer {
    const data = this.rest.length
      ? Buffer.concat([this.rest, pcm])
      : Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length);
    // Two stereo frames, eight bytes, make one output sample.
    const samples = Math.floor(data.length / 8);
    const out = Buffer.allocUnsafe(samples * 2);
    for (let i = 0; i < samples; i++) {
      const at = i * 8;
      const sum = data.readInt16LE(at) + data.readInt16LE(at + 2) + data.readInt16LE(at + 4) + data.readInt16LE(at + 6);
      out.writeInt16LE(Math.round(sum / 4), i * 2);
    }
    this.rest = Buffer.from(data.subarray(samples * 8));
    return out;
  }
}

/** 24 kHz mono to 48 kHz stereo. */
export class Upsampler {
  private rest?: number;
  private last = 0;

  push(pcm: Uint8Array): Buffer {
    let data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length);
    if (this.rest !== undefined) data = Buffer.concat([Buffer.from([this.rest]), data]);
    this.rest = data.length % 2 ? data[data.length - 1] : undefined;
    const samples = Math.floor(data.length / 2);
    const out = Buffer.allocUnsafe(samples * 8);
    for (let i = 0; i < samples; i++) {
      const now = data.readInt16LE(i * 2);
      const between = (this.last + now) >> 1;
      const at = i * 8;
      out.writeInt16LE(between, at);
      out.writeInt16LE(between, at + 2);
      out.writeInt16LE(now, at + 4);
      out.writeInt16LE(now, at + 6);
      this.last = now;
    }
    return out;
  }

  /** After a gap, the next sample does not follow the last one. */
  reset() {
    this.rest = undefined;
    this.last = 0;
  }
}

/**
 * A voice sends a steady stream, silence included. Played as it comes, the bot would seem to speak
 * all the time, and every stall on the way would stay as delay for the rest of the call. This lets
 * speech through with the short pauses inside it, and drops the silence around it.
 */
export class SilenceGate {
  private quietMs = Number.POSITIVE_INFINITY;

  constructor(
    private readonly keepMs = 300,
    private readonly floor = 24,
  ) {}

  /** Whether to play this chunk of 24 kHz mono s16le. */
  pass(pcm: Uint8Array): boolean {
    const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length - (pcm.length % 2));
    for (let i = 0; i < data.length; i += 2) {
      const sample = data.readInt16LE(i);
      if (sample > this.floor || sample < -this.floor) {
        this.quietMs = 0;
        return true;
      }
    }
    this.quietMs += data.length / 48;
    return this.quietMs <= this.keepMs;
  }

  reset() {
    this.quietMs = Number.POSITIVE_INFINITY;
  }
}
