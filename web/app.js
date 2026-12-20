const TEXT = {
  en: {
    voice: 'Voice',
    language: 'Language',
    speaker: 'Speaker',
    pace: 'Pace',
    paces: { slow: 'Slow', normal: 'Normal', fast: 'Fast', faster: 'Very fast' },
    f: 'female',
    m: 'male',
    start: 'Start talking',
    stop: 'Pause',
    finish: 'End voice mode',
    steer: 'Interrupt for queued requests',
    permission: 'Review the permission request in Claude Code. Voice cannot approve it.',
    mute: 'Mute mic',
    unmute: 'Unmute mic',
    muted: 'Mic muted',
    send: 'Send',
    placeholder: 'Type names, paths or links here',
    hint: 'Press “Start talking” to talk to Claude Code. You can keep talking while it works.',
    connecting: 'Connecting…',
    idle: 'Not connected',
    listening: 'Agent is ready',
    working: 'Agent is working',
    away: 'Ask Claude Code to start voice mode or run /t2a:talk.',
    gone: 'Voice mode has ended. You can close this page.',
    elsewhere: 'This conversation was opened in another tab.',
    sent: 'Waiting for the agent',
    taken: 'Agent is on it',
    done: 'Done',
    noVoice:
      'No voice can be used yet, because the API keys are missing. Ask the agent in the terminal to set them up: it can take them from a .env file of your project.',
    blocked: 'API key missing',
    noMic: 'The microphone is not available: ',
    silence: 'Hung up after a long silence.',
    lost: 'The connection was lost.',
    filtered: 'The voice provider’s content filter stopped that passage. The text is shown above. Calling back…',
    minutes: 'min',
  },
  ja: {
    voice: '声',
    language: '言語',
    speaker: '話し手',
    pace: '話す速さ',
    paces: { slow: 'ゆっくり', normal: 'ふつう', fast: '速め', faster: 'とても速い' },
    f: '女性',
    m: '男性',
    start: '話し始める',
    stop: '一時停止',
    finish: '通話を終える',
    steer: '割り込む',
    permission: 'Claude Code の画面で権限を確認してください。声では許可できません。',
    mute: 'ミュート',
    unmute: 'ミュート解除',
    muted: 'ミュート中',
    send: '送る',
    placeholder: '名前・パス・リンクなどはここに入力',
    hint: '「話し始める」を押して、Claude Code に声で頼んでみましょう。作業中も会話を続けられます。',
    connecting: 'つないでいます…',
    idle: '未接続',
    listening: 'エージェントは待機中',
    working: 'エージェントが作業中',
    away: 'Claude Code に「声で話そう」と頼むか、/t2a:talk を実行してください。',
    gone: '音声での待ち受けが終わりました。このページは閉じてかまいません。',
    elsewhere: 'この会話は別のタブで開かれました。',
    sent: 'エージェントの手が空くのを待っています',
    taken: 'エージェントが対応中',
    done: '完了',
    noVoice:
      'API キーがないため、まだ話せません。ターミナルのエージェントに設定を頼んでください。プロジェクトの .env から読むこともできます。',
    blocked: 'API キー未設定',
    noMic: 'マイクを使えません: ',
    silence: 'しばらく会話がなかったので、通話を終えました。',
    lost: '接続が切れました。',
    filtered: '声の提供元の内容フィルターが、いまの読み上げを止めました。文章は上に表示されています。かけ直します…',
    minutes: '分',
  },
};
const LANGUAGES = {
  en: 'English',
  ja: '日本語',
  zh: '中文',
  ko: '한국어',
  es: 'Español',
  pt: 'Português',
  fr: 'Français',
  de: 'Deutsch',
};

const $ = (id) => document.getElementById(id);
const system = navigator.language.slice(0, 2);
const t = TEXT[system] ?? TEXT.en;
document.documentElement.lang = TEXT[system] ? system : 'en';
for (const el of document.querySelectorAll('[data-t]')) el.textContent = t[el.dataset.t];
$('typed').placeholder = t.placeholder;
$('typed').setAttribute('aria-label', t.placeholder);

const saved = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const save = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {}
};

for (const [id, name] of Object.entries(LANGUAGES)) $('language').append(new Option(name, id));
$('language').value = saved('language') ?? (LANGUAGES[system] ? system : 'en');
$('language').onchange = () => {
  save('language', $('language').value);
  speakers();
};
$('voice').onchange = () => {
  save('voice', $('voice').value);
  speakers();
  render(); // only some voices can change pace
};
$('speaker').onchange = () => save(speakerKey(), $('speaker').value);

for (const [id, name] of Object.entries(t.paces)) $('pace').append(new Option(name, id));
$('pace').value = t.paces[saved('pace')] ? saved('pace') : 'normal';
// The pace can be changed while talking: the voice is told, the call goes on.
$('pace').onchange = () => {
  save('pace', $('pace').value);
  if (call?.live) send({ type: 'pace', pace: $('pace').value });
};

/** Remembered per voice and language, because nobody speaks them all. */
const speakerKey = () => `speaker:${$('voice').value}:${$('language').value}`;
function speakers() {
  const list = voices.find((v) => v.id === $('voice').value)?.speakers[$('language').value] ?? [];
  $('speaker').replaceChildren(...list.map((s) => new Option(`${s.name} · ${t[s.kind]}`, s.id)));
  const last = saved(speakerKey());
  if (list.some((s) => s.id === last)) $('speaker').value = last;
}

let voices = [];
let lastRedial = 0;
let redialTimer;
// Keep the user's choice through redials, including while waiting for microphone permission.
let muted = false;
let steerToken;
let call = null; // the conversation in progress, see start()
let agent = 'away';
let seconds = 0;
let closedForGood = null;

// ---- what is on the page ----

function render() {
  const live = !!call?.live;
  document.body.classList.toggle('live', live);
  document.body.classList.toggle('muted', muted);
  $('mute').textContent = muted ? t.unmute : t.mute;
  $('finish').disabled = !!closedForGood || ws.readyState !== WebSocket.OPEN;
  $('steer').hidden = !live || !steerToken;
  $('mute').disabled = !!closedForGood;
  $('go').textContent = call ? t.stop : t.start;
  $('go').disabled = !!closedForGood || !voices.some((v) => !v.unavailable);
  $('voice').disabled = $('language').disabled = $('speaker').disabled = !!call;
  $('pace').disabled = !voices.find((v) => v.id === $('voice').value)?.pace;
  $('typed').disabled = $('send').disabled = !live;
  const minutes = seconds ? ` · ${(seconds / 60).toFixed(1)} ${t.minutes}` : '';
  const idle = voices.length && voices.every((v) => v.unavailable) ? t.blocked : t.idle;
  const status = !call ? idle : live ? t[agent] + minutes : t.connecting;
  $('state').textContent = closedForGood ?? (muted ? `${t.muted} · ${status}` : status);
}

/** How much stays on the page. An hour of talking must not slow the tab down. */
const MAX_SHOWN = 120;
const spoken = new Map();
function add(cls, text) {
  $('hint')?.remove();
  const el = document.createElement('div');
  el.className = cls;
  el.textContent = text;
  const log = $('log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.append(el);
  while (log.childElementCount > MAX_SHOWN) log.firstElementChild.remove();
  if (atEnd) log.scrollTop = log.scrollHeight;
  return el;
}

function transcript(role, delta, line) {
  let el = spoken.get(line);
  if (!el?.isConnected) {
    el = add(role, '');
    spoken.set(line, el);
    // Lines that scrolled off the top are gone for good.
    for (const [id, old] of spoken) if (!old.isConnected) spoken.delete(id);
  }
  el.textContent += delta;
  $('log').scrollTop = $('log').scrollHeight;
}

const tasks = new Map();
function task({ id, text, state }) {
  let el = tasks.get(id);
  // A task whose line has scrolled off is shown again when it changes, so that its end is seen.
  if (!el?.isConnected) {
    el = add('task', '');
    tasks.set(id, el);
    for (const [key, old] of tasks) if (!old.isConnected) tasks.delete(key);
  }
  el.classList.toggle('done', state === 'done');
  el.textContent = text ? `${t[state]}: ${text}` : t[state];
}

// ---- the link to the local server ----

const ws = new WebSocket(`ws://${location.host}/ws${location.search}`);
ws.binaryType = 'arraybuffer';
const send = (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
ws.onclose = (e) => {
  closedForGood = e.code === 4001 ? t.elsewhere : t.gone;
  hangUp();
};
ws.onmessage = ({ data }) => {
  if (data instanceof ArrayBuffer) return call?.play?.(data);
  const m = JSON.parse(data);
  if (m.type === 'hello') {
    voices = m.voices;
    agent = m.agent;
    $('voice').replaceChildren(); // "hello" comes again when keys are set up while the page is open
    for (const v of voices) {
      const o = new Option(v.unavailable ? `${v.label} (${v.unavailable})` : v.label, v.id);
      o.disabled = !!v.unavailable;
      $('voice').append(o);
    }
    const usable = (id) => voices.some((v) => v.id === id && !v.unavailable);
    const pick = [saved('voice'), m.voice, ...voices.map((v) => v.id)].find(usable);
    if (pick) {
      $('voice').value = pick;
      speakers();
    } else {
      $('hint')?.remove();
      add('error', [t.noVoice, ...voices.map((v) => `${v.label}: ${v.unavailable}`)].join('\n'));
    }
  } else if (m.type === 'steer') {
    steerToken = call?.live ? m.token : null;
    $('steer').textContent = `${t.steer} (${m.queued})`;
  } else if (m.type === 'permission') add('note', t.permission);
  else if (m.type === 'answer') call?.answer?.(m.sdp);
  else if (m.type === 'ready') {
    if (call) call.live = true;
  } else if (m.type === 'agent') agent = m.state;
  else if (m.type === 'usage') seconds = m.seconds;
  else if (m.type === 'transcript') transcript(m.role, m.delta, m.line);
  else if (m.type === 'task') task(m);
  else if (m.type === 'note') add('note', m.text);
  else if (m.type === 'result') {
    // A completed task does not mean the voice provider played the answer.
    if (m.text) add('answer', `Claude Code · ${m.text}`);
    if (m.details) add('details', m.details);
  } else if (m.type === 'flush') call?.flush?.();
  else if (m.type === 'error') add('error', m.message);
  else if (m.type === 'ended') {
    if (m.reason === 'idle') add('note', t.silence);
    else if (m.reason === 'content') add('note', t.filtered);
    else if (!['closed', 'failed', 'replaced'].includes(m.reason)) add('note', `${t.lost} (${m.reason})`);
    hangUp();
    // The provider's filter cut the call, not the user: call back, but not in a loop.
    if (m.reason === 'content' && Date.now() - lastRedial > 60_000) {
      lastRedial = Date.now();
      redialTimer = setTimeout(start, 500);
    }
  }
  render();
};

// ---- calls ----

async function start() {
  const voice = voices.find((v) => v.id === $('voice').value);
  if (!voice || call || closedForGood) return;
  clearTimeout(redialTimer);
  const mine = { live: false, close: [] };
  call = mine;
  seconds = 0;
  render();
  // Created within the click, or the browser will not let it make sound.
  const audio = new AudioContext();
  mine.close.push(() => audio.close());
  try {
    let mic;
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      throw new Error(t.noMic + e.message);
    }
    mine.close.push(() => {
      for (const track of mic.getTracks()) track.stop();
    });
    if (call !== mine) return end(mine);
    mine.tracks = mic.getAudioTracks();
    for (const track of mine.tracks) track.enabled = !muted;
    const [track] = mine.tracks;
    // No device or group id: those identify the user's hardware.
    const { sampleRate, channelCount, echoCancellation, noiseSuppression, autoGainControl } =
      track?.getSettings() ?? {};
    send({
      type: 'log',
      event: 'mic_open',
      data: {
        muted: track?.muted,
        state: track?.readyState,
        sampleRate,
        channelCount,
        echoCancellation,
        noiseSuppression,
        autoGainControl,
      },
    });
    const source = audio.createMediaStreamSource(mic);
    meter(mine, audio, source);
    const sdp = voice.transport === 'webrtc' ? await webrtc(mine, mic) : await pcm(mine, audio, source);
    if (call !== mine) return end(mine);
    send({
      type: 'start',
      voice: voice.id,
      language: $('language').value,
      speaker: $('speaker').value,
      pace: $('pace').value,
      sdp,
    });
  } catch (e) {
    add('error', e.message);
    if (call === mine) hangUp();
    else end(mine);
  }
}

function end(c) {
  for (const f of c.close.splice(0)) f();
}

function hangUp() {
  steerToken = null;
  clearTimeout(redialTimer);
  const c = call;
  call = null;
  if (c) end(c);
  render();
}

/** The browser and the provider talk directly; the local server only passes the handshake on. */
async function webrtc(mine, mic) {
  const pc = new RTCPeerConnection();
  mine.close.push(() => pc.close());
  const note = (event, data) => send({ type: 'log', event, data });
  pc.oniceconnectionstatechange = () => note('ice', pc.iceConnectionState);
  for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
  pc.ontrack = (e) => {
    $('out').srcObject = new MediaStream([e.track]);
    note('track', { kind: e.track.kind, muted: e.track.muted });
    e.track.onunmute = () => note('track_unmuted');
    // Sound that the browser refuses to play looks exactly like a voice that says nothing.
    $('out')
      .play()
      .then(() => note('playing'))
      .catch((err) => note('play_refused', err.message));
  };
  mine.close.push(() => {
    $('out').srcObject = null;
  });
  pc.createDataChannel('oai-events'); // Required by the provider. Events reach us through the server.
  pc.onconnectionstatechange = () => {
    note('connection', pc.connectionState);
    if (pc.connectionState === 'failed' && call === mine) send({ type: 'stop' });
  };
  mine.answer = (sdp) =>
    pc
      .setRemoteDescription({ type: 'answer', sdp })
      .then(() => note('answer_set'))
      .catch((e) => {
        note('answer_refused', e.message);
        add('error', e.message);
      });
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    setTimeout(resolve, 2000);
    pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && resolve();
  });
  note('offer', {
    ice: pc.iceGatheringState,
    candidates: (pc.localDescription.sdp.match(/a=candidate/g) ?? []).length,
  });
  return pc.localDescription.sdp;
}

/** Audio goes through the local server in both directions. */
async function pcm(mine, audio, source) {
  await audio.audioWorklet.addModule('/worklet.js');
  const mic = new AudioWorkletNode(audio, 'mic', { numberOfOutputs: 0 });
  mic.port.onmessage = ({ data }) => {
    if (call !== mine || !mine.live || ws.readyState !== WebSocket.OPEN) return;
    // Keep the audio clock running, including for frames queued before the mute click.
    if (muted) new Uint8Array(data).fill(0);
    ws.send(data);
  };
  source.connect(mic);
  const speaker = new AudioWorkletNode(audio, 'speaker', { numberOfInputs: 0, outputChannelCount: [1] });
  speaker.connect(audio.destination);
  // Gaps and overflows in what was played: a crackling voice shows up here.
  speaker.port.onmessage = ({ data }) => send({ type: 'log', event: 'speaker', data });
  mine.play = (data) => speaker.port.postMessage(data, [data]);
  mine.flush = () => speaker.port.postMessage('flush');
}

/** Shows that the microphone works. */
function meter(mine, audio, source) {
  const analyser = audio.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let peak = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    const loud = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
    $('level').style.setProperty('--loud', (1 + Math.min(loud * 8, 1)).toFixed(2));
    // How loud the microphone was, every five seconds: silence here means the fault is local.
    peak = Math.max(peak, loud);
    if (++ticks % 62 === 0) {
      send({ type: 'log', event: 'mic', data: { peak: Number(peak.toFixed(4)), context: audio.state } });
      peak = 0;
    }
  }, 80);
  mine.close.push(() => clearInterval(timer));
}

$('steer').onclick = () => {
  if (!steerToken || !call?.live) return;
  send({ type: 'steer', token: steerToken });
  steerToken = null;
  render();
};
$('finish').onclick = () => {
  send({ type: 'end' });
  closedForGood = t.gone;
  hangUp();
};
function setMuted(value) {
  muted = value;
  for (const track of call?.tracks ?? []) track.enabled = !muted;
  render();
}
$('mute').onclick = () => setMuted(!muted);
$('go').onclick = () => {
  if (!call) return void start();
  send({ type: 'stop' });
  hangUp();
};
$('form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('typed').value.trim();
  if (!text) return;
  send({ type: 'typed', text });
  add('user', text);
  $('typed').value = '';
};
render();
