import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
});

// Run the page's actual handlers with a fake microphone and no provider connection.
function page() {
  vi.useFakeTimers();
  const elements: Record<string, any> = {};
  const element = () => ({ append: vi.fn(), replaceChildren() {}, setAttribute() {}, remove() {} });
  const track = { enabled: true, getSettings: () => ({}), stop: vi.fn() };
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }));
  const send = vi.fn();
  const ports: Record<string, any> = {};
  const socket = runInNewContext(`${readFileSync('web/app.js', 'utf8')}\nws`, {
    document: {
      documentElement: {},
      body: { classList: { toggle() {} } },
      getElementById: (id: string) => (elements[id] ??= element()),
      createElement: element,
      querySelectorAll: () => [],
    },
    location: {},
    crypto,
    navigator: { language: 'en', mediaDevices: { getUserMedia } },
    Option: class {},
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      send = send;
    },
    AudioContext: class {
      audioWorklet = { addModule() {} };
      createMediaStreamSource() {
        return { connect() {} };
      }
      createAnalyser() {
        return {};
      }
      close() {}
    },
    AudioWorkletNode: class {
      port = {};
      constructor(_: unknown, name: string) {
        ports[name] = this.port;
      }
      connect() {}
    },
    setTimeout,
    clearTimeout,
    setInterval: vi.fn(),
    clearInterval,
  });
  const receive = (message: object) => socket.onmessage({ data: JSON.stringify(message) });
  receive({ type: 'hello', voices: [{ id: 'fish', speakers: {} }], agent: 'listening' });
  const frame = () => ports.mic.onmessage({ data: Uint8Array.of(42).buffer });
  return { elements, track, getUserMedia, send, receive, frame, socket };
}

it('shows the exact agent result even without speech, and keeps details separate', () => {
  const { receive, elements } = page();
  receive({ type: 'result', text: '完了しました。', details: 'README.md' });
  expect(elements.log.append.mock.calls.map(([el]: [{ textContent: string }]) => el.textContent)).toEqual([
    'Claude Code · 完了しました。',
    'README.md',
  ]);
});

it('mutes during permission, silences queued frames and keeps typing available', async () => {
  const { elements, track, send, receive, frame } = page();
  elements.go.onclick();
  elements.mute.onclick();
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'ready' });
  expect(track.enabled).toBe(false);
  expect(elements.typed.disabled).toBe(false);
  frame();
  expect(send).toHaveBeenLastCalledWith(Uint8Array.of(0).buffer);
  elements.mute.onclick();
  expect(track.enabled).toBe(true);
  frame();
  expect(send).toHaveBeenLastCalledWith(Uint8Array.of(42).buffer);
  elements.go.onclick();
  send.mockClear();
  frame();
  expect(send).not.toHaveBeenCalled();
});

it('offers an explicit interrupt while live and can end voice mode while paused', async () => {
  const { elements, receive, send } = page();
  elements.go.onclick();
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'ready' });
  expect(elements.steer.hidden).toBe(true);
  receive({ type: 'steer', token: 'offer', queued: 1 });
  expect(elements.steer.hidden).toBe(false);
  elements.steer.onclick();
  expect(send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'steer', token: 'offer' }));
  expect(elements.steer.hidden).toBe(true);
  elements.go.onclick();
  expect(send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'stop' }));
  elements.finish.onclick();
  expect(send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'end' }));
  expect(elements.go.disabled).toBe(true);
});

it('keeps the mic muted when the provider triggers a redial', async () => {
  const { elements, receive, track, getUserMedia } = page();
  elements.mute.onclick();
  elements.go.onclick();
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'ended', reason: 'content' });
  track.enabled = true;
  await vi.advanceTimersByTimeAsync(500);
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  expect(track.enabled).toBe(false);
});

it.each(['close', 'manual'])('cancels a pending redial on %s', async (action) => {
  const { elements, receive, socket, getUserMedia } = page();
  elements.go.onclick();
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: 'ended', reason: 'content' });
  if (action === 'close') socket.onclose({ code: 4001 });
  else {
    elements.go.onclick();
    elements.go.onclick();
  }
  const count = getUserMedia.mock.calls.length;
  await vi.advanceTimersByTimeAsync(500);
  expect(getUserMedia).toHaveBeenCalledTimes(count);
});
