// Microphone and speaker for voices that send audio through the local server.
// On the wire: 24 kHz mono 16-bit. The audio device runs at its own rate, hence the resampling.
const WIRE_RATE = 24000;
const FRAME = 480; // 20 ms
// Buffer this much before playing, to ride out jitter. More after every gap, since a gap is heard as a click.
const START_AFTER = WIRE_RATE * 0.1;
const START_AFTER_MAX = WIRE_RATE * 0.4;
const START_STEP = WIRE_RATE * 0.06;
/** Audio that comes back this soon after running dry was late, not a new sentence. */
const GAP_S = 0.4;
/** Fade over this much at the start and before running dry, so that neither is a click. */
const FADE = WIRE_RATE * 0.005;
// A voice may send a whole answer faster than it is spoken. Nothing of it may be dropped.
const MAX_BUFFER = WIRE_RATE * 120;
const REPORT_EVERY_S = 5;

class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / WIRE_RATE;
    this.sum = 0;
    this.count = 0;
    this.phase = 0;
    this.frame = new Int16Array(FRAME);
    this.filled = 0;
  }
  process([input]) {
    const samples = input[0];
    if (!samples) return true;
    for (const s of samples) {
      // Averaging is a crude low-pass filter, and good enough for speech.
      this.sum += s;
      this.count++;
      this.phase++;
      while (this.phase >= this.step) {
        this.phase -= this.step;
        const v = this.count ? this.sum / this.count : s;
        this.sum = this.count = 0;
        this.frame[this.filled++] = Math.max(-1, Math.min(1, v)) * 32767;
        if (this.filled === FRAME) {
          this.port.postMessage(this.frame.slice().buffer);
          this.filled = 0;
        }
      }
    }
    return true;
  }
}

class Speaker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = WIRE_RATE / sampleRate;
    this.buffer = new Float32Array(MAX_BUFFER);
    this.read = 0; // fractional position
    this.size = 0;
    this.playing = false;
    this.startAfter = START_AFTER;
    this.gain = 0;
    this.dryAt = -1;
    this.stats = { gaps: 0, dropped: 0, most: 0 };
    this.reportAt = REPORT_EVERY_S;
    this.port.onmessage = ({ data }) => {
      if (data === 'flush') {
        this.size = 0;
        this.playing = false;
        this.dryAt = -1;
        return;
      }
      const pcm = new Int16Array(data);
      if (this.dryAt >= 0 && currentTime - this.dryAt < GAP_S) {
        // The sentence was not over: the audio was late. Keep more in hand from now on.
        this.stats.gaps++;
        this.startAfter = Math.min(START_AFTER_MAX, this.startAfter + START_STEP);
      }
      this.dryAt = -1;
      const start = Math.floor(this.read);
      for (const v of pcm) {
        if (this.size >= MAX_BUFFER - 2) {
          this.stats.dropped++;
          continue;
        }
        this.buffer[(start + this.size++) % MAX_BUFFER] = v / 32768;
      }
      this.stats.most = Math.max(this.stats.most, this.size);
    };
  }
  process(_inputs, [output]) {
    if (!this.playing && this.size >= this.startAfter) this.playing = true;
    const channel = output[0];
    const up = this.step / FADE;
    for (let i = 0; i < channel.length; i++) {
      if (!this.playing || this.size < 2) {
        if (this.playing) this.dryAt = currentTime;
        this.playing = false;
        this.gain = 0;
        channel[i] = 0;
        continue;
      }
      const at = Math.floor(this.read);
      const t = this.read - at;
      const a = this.buffer[at % MAX_BUFFER];
      const b = this.buffer[(at + 1) % MAX_BUFFER];
      this.gain = Math.min(1, this.gain + up);
      channel[i] = (a + (b - a) * t) * Math.min(this.gain, this.size / FADE);
      const next = this.read + this.step;
      this.size -= Math.floor(next) - at;
      this.read = next % MAX_BUFFER;
    }
    for (let c = 1; c < output.length; c++) output[c].set(channel);
    if (currentTime >= this.reportAt) {
      this.reportAt = currentTime + REPORT_EVERY_S;
      const { gaps, dropped, most } = this.stats;
      if (gaps || dropped || most) {
        this.port.postMessage({
          gaps,
          dropped_ms: Math.round((dropped / WIRE_RATE) * 1000),
          most_buffered_ms: Math.round((most / WIRE_RATE) * 1000),
          start_after_ms: Math.round((this.startAfter / WIRE_RATE) * 1000),
        });
      }
      this.stats = { gaps: 0, dropped: 0, most: 0 };
    }
    return true;
  }
}

registerProcessor('mic', Mic);
registerProcessor('speaker', Speaker);
