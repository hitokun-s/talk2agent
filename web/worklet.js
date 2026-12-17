// Microphone and speaker for voices that send audio through the local server.
// On the wire: 24 kHz mono 16-bit. The audio device runs at its own rate, hence the resampling.
const WIRE_RATE = 24000;
const FRAME = 480; // 20 ms
const START_AFTER = WIRE_RATE * 0.06; // Buffer this much before playing, to ride out jitter.
const MAX_BUFFER = WIRE_RATE * 2;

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
    this.port.onmessage = ({ data }) => {
      if (data === 'flush') {
        this.size = 0;
        this.playing = false;
        return;
      }
      const pcm = new Int16Array(data);
      const start = Math.floor(this.read);
      for (const v of pcm) {
        if (this.size >= MAX_BUFFER - 2) break;
        this.buffer[(start + this.size++) % MAX_BUFFER] = v / 32768;
      }
    };
  }
  process(_inputs, [output]) {
    if (!this.playing && this.size >= START_AFTER) this.playing = true;
    const channel = output[0];
    for (let i = 0; i < channel.length; i++) {
      if (!this.playing || this.size < 2) {
        this.playing = false;
        channel[i] = 0;
        continue;
      }
      const at = Math.floor(this.read);
      const t = this.read - at;
      const a = this.buffer[at % MAX_BUFFER];
      const b = this.buffer[(at + 1) % MAX_BUFFER];
      channel[i] = a + (b - a) * t;
      const next = this.read + this.step;
      this.size -= Math.floor(next) - at;
      this.read = next % MAX_BUFFER;
    }
    for (let c = 1; c < output.length; c++) output[c].set(channel);
    return true;
  }
}

registerProcessor('mic', Mic);
registerProcessor('speaker', Speaker);
