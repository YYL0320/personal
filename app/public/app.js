// 数字人医生 POC 前端
// 链路：按住说话 → WAV(24k mono) → /api/asr → /api/chat(SSE) → 分句 → /api/tts(SSE pcm) → 采样精确排队播放 → 口型

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

const SAMPLE_RATE = 24000;

// 与 avatar/models.json 的编号保持一致，方便直接说“我要 5 号”
const AVATARS = [
  { id: 'tsukuyomi', index: 1, file: 'models/Tsukuyomi.vrm', label: '01 · つくよみちゃん' },
  { id: 'a', index: 2, file: 'models/AvatarSample_A.vrm', label: '02 · AvatarSample A' },
  { id: 'vivi', index: 3, file: 'models/Vivi.vrm', label: '03 · Vivi' },
  { id: 'shino', index: 4, file: 'models/Shino.vrm', label: '04 · 千駄ヶ谷 篠' },
  { id: 'victoria', index: 5, file: 'models/Victoria.vrm', label: '05 · Victoria' },
  { id: 'darkness', index: 6, file: 'models/DarknessShibu.vrm', label: '06 · Darkness Shibu' },
  { id: 'b', index: 7, file: 'models/AvatarSample_B.vrm', label: '07 · AvatarSample B' },
  { id: 'base', index: 8, file: 'models/BaseFemale.vrm', label: '08 · VRoid Base' },
];

const SYSTEM = '你是一位社区医生，正在做高血压随访。规矩：每次最多两句，句子短，像面对面说话；不用敬语堆砌，不用列表，不给具体药量，不劝人自行停药。语气温和但不甜腻。先回应患者说的，再问一个最关键的问题。';

// ---------- DOM ----------
const $ = (s) => document.querySelector(s);
const el = {
  stage: $('#stage'), hud: $('#hud'), subs: $('#subs'), state: $('#state'), stateText: $('#stateText'),
  talk: $('#talk'), talkLabel: $('#talkLabel'), picker: $('#avatarPicker'),
  typeToggle: $('#typeToggle'), typebar: $('#typebar'), typeInput: $('#typeInput'), typeSend: $('#typeSend'),
  stop: $('#stopBtn'), boot: $('#boot'), bootText: $('#bootText'), bootBar: $('#bootBar'),
};

// ---------- 状态 ----------
const S = {
  mode: 'idle',            // idle | listening | thinking | speaking
  messages: [],            // 对话历史
  tRelease: 0,
  busy: false,
  ac: null,
  playHead: 0,
  segments: [],
  liveSources: new Set(),
  abort: null,
  ttsAbort: null,
};

function setMode(m, text) {
  S.mode = m;
  el.state.dataset.s = m;
  const t = text ?? { idle: '待机', listening: '在听…', thinking: '思考中…', speaking: '在说' }[m];
  el.stateText.textContent = t;
  if (m !== 'listening') {
    el.talkLabel.textContent = { idle: '按住说话', thinking: '按住可插话', speaking: '打断并说话' }[m] || '按住说话';
  }
}

function bubble(text, cls = 'her') {
  // 第一次真人发言后，把开场提示撤掉
  if (cls === 'me' || cls === 'err') el.subs.querySelector('.intro')?.remove();
  const d = document.createElement('div');
  d.className = 'bubble ' + cls;
  d.textContent = text;
  el.subs.appendChild(d);
  while (el.subs.children.length > 3) el.subs.firstChild.remove();
  return d;
}

function hud(key, ms, red) {
  const b = el.hud.querySelector(`[data-k="${key}"]`);
  if (!b || ms == null || ms < 0) return;
  b.textContent = `${Math.round(ms)} ms`;
  b.className = ms > red ? (ms > red * 2 ? 'bad' : 'warn') : '';
}

// ---------- 场景 ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
el.stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 30);
camera.position.set(0, 1.42, 1.45);

// 光：冷白主光 + 暖侧补 + 背后轮廓
const key = new THREE.DirectionalLight(0xffffff, 2.1); key.position.set(1.1, 2.2, 2.0); scene.add(key);
const fill = new THREE.DirectionalLight(0xbfe0ff, 1.25); fill.position.set(-2.0, 1.2, 1.3); scene.add(fill);
const rim = new THREE.DirectionalLight(0xa8ffe0, 1.5); rim.position.set(-0.3, 1.8, -2.2); scene.add(rim);
scene.add(new THREE.AmbientLight(0xffffff, 0.42));

function fit() {
  const w = el.stage.clientWidth, h = el.stage.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(fit).observe(el.stage);
fit();

// ---------- 形象 ----------
const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));

const A = {
  vrm: null, root: null, head: new THREE.Vector3(0, 1.4, 0),
  blink: 0, blinkAt: 2.2, mouth: 0, speaking: false, thinkT: 0, loadToken: 0,
};

async function loadAvatar(id) {
  const item = AVATARS.find((a) => a.id === id) || AVATARS[1];
  const token = ++A.loadToken;
  el.boot.style.display = 'grid';
  el.boot.style.opacity = '1';
  el.bootText.textContent = `正在加载 ${item.label}`;
  el.bootBar.style.width = '15%';

  if (A.vrm) {
    scene.remove(A.root);
    VRMUtils.deepDispose(A.vrm.scene);
    A.vrm = null;
  }

  const gltf = await loader.loadAsync(`/${item.file}`);
  if (token !== A.loadToken) return;
  el.bootBar.style.width = '70%';

  const vrm = gltf.userData.vrm;
  if (!vrm) throw new Error('不是 VRM 文件');

  VRMUtils.removeUnnecessaryVertices(gltf.scene);
  VRMUtils.combineSkeletons(gltf.scene);
  VRMUtils.rotateVRM0(vrm);
  vrm.scene.traverse((o) => { o.frustumCulled = false; });

  const root = new THREE.Group();
  root.add(vrm.scene);
  scene.add(root);

  vrm.scene.updateMatrixWorld(true);
  const headNode = vrm.humanoid?.getNormalizedBoneNode('head');
  if (headNode) headNode.getWorldPosition(A.head);
  camera.position.set(0, A.head.y + 0.03, 1.34);
  camera.lookAt(0, A.head.y - 0.12, 0);
  vrm.lookAt.target = camera;

  // VRM 静置是 T-pose，把上臂放下来
  const hum = vrm.humanoid;
  if (hum) {
    const setz = (n, v) => { const b = hum.getNormalizedBoneNode(n); if (b) b.rotation.z = v; };
    const sety = (n, v) => { const b = hum.getNormalizedBoneNode(n); if (b) b.rotation.y = v; };
    setz('leftUpperArm', 1.18); setz('rightUpperArm', -1.18);
    sety('leftLowerArm', 0.18); sety('rightLowerArm', -0.18);
  }

  A.vrm = vrm;
  A.root = root;
  vrm.update(0);

  el.bootBar.style.width = '100%';
  setTimeout(() => { el.boot.style.opacity = '0'; setTimeout(() => (el.boot.style.display = 'none'), 400); }, 260);
  el.talk.disabled = false;
  el.talkLabel.textContent = '按住说话';
  return vrm;
}

// ---------- 音频分析 → 口型帧 ----------
// 每 10ms 一帧：总能量（张嘴）+ 三频段占比（a / i / o-u 的形状）
function analyze(f32) {
  const hop = Math.round(SAMPLE_RATE * 0.01);
  const nFrames = Math.max(1, Math.ceil(f32.length / hop));
  const open = new Float32Array(nFrames);
  const wA = new Float32Array(nFrames);
  const wI = new Float32Array(nFrames);
  const wU = new Float32Array(nFrames);

  const a400 = 1 - Math.exp((-2 * Math.PI * 500) / SAMPLE_RATE);
  const a1600 = 1 - Math.exp((-2 * Math.PI * 1600) / SAMPLE_RATE);
  let lp1 = 0, lp2 = 0, i = 0;

  for (let f = 0; f < nFrames; f++) {
    let sx = 0, sl = 0, sm = 0, sh = 0, cnt = 0;
    for (let k = 0; k < hop && i < f32.length; k++, i++) {
      const x = f32[i];
      lp1 += a400 * (x - lp1);
      lp2 += a1600 * (x - lp2);
      const low = lp1, mid = lp2 - lp1, high = x - lp2;
      sx += x * x; sl += low * low; sm += mid * mid; sh += high * high; cnt++;
    }
    cnt = Math.max(cnt, 1);
    const eL = Math.sqrt(sl / cnt), eM = Math.sqrt(sm / cnt), eH = Math.sqrt(sh / cnt);
    const tot = eL + eM + eH + 1e-7;
    open[f] = Math.sqrt(sx / cnt);
    wA[f] = (eL * 0.62 + eM * 0.38) / tot;
    wI[f] = eH / tot;
    wU[f] = (eL / tot) * (1 - eM / tot);
  }

  // 用本句 95 分位做自适应归一化，避免小声说话嘴张不开
  const sorted = Float32Array.from(open).sort();
  const p95 = Math.max(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))], 0.012);
  let env = 0;
  for (let f = 0; f < nFrames; f++) {
    const target = Math.pow(Math.min(1, open[f] / p95), 0.72);
    // 起音快、收音慢，读起来才不抖
    env += (target - env) * (target > env ? 0.72 : 0.34);
    open[f] = env;
  }
  return { hopSec: hop / SAMPLE_RATE, open, wA, wI, wU, nFrames };
}

const AC = () => {
  if (!S.ac) S.ac = new (window.AudioContext || window.webkitAudioContext)();
  if (S.ac.state === 'suspended') S.ac.resume();
  return S.ac;
};

function schedulePcm(int16) {
  const ac = AC();
  const f32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) f32[i] = int16[i] / 32768;

  const buf = ac.createBuffer(1, f32.length, SAMPLE_RATE);
  buf.copyToChannel(f32, 0);

  const now = ac.currentTime;
  if (S.playHead < now + 0.03) S.playHead = now + 0.07;

  const src = ac.createBufferSource();
  src.buffer = buf;
  src.connect(ac.destination);
  src.start(S.playHead);
  S.liveSources.add(src);
  src.onended = () => S.liveSources.delete(src);

  const seg = analyze(f32);
  seg.start = S.playHead;
  seg.dur = buf.duration;
  S.segments.push(seg);
  S.playHead += buf.duration;

  if (!S.speaking) { S.speaking = true; setMode('speaking'); }
  return { at: now, bytes: f32.length * 2 };
}

function stopSpeaking() {
  for (const s of S.liveSources) { try { s.stop(); } catch {} }
  S.liveSources.clear();
  S.segments.length = 0;
  S.speaking = false;
  S.playHead = 0;
  A.mouth = 0;
}

function prune() {
  const ac = AC();
  const t = ac.currentTime;
  if (S.segments.length && t > S.segments[0].start + S.segments[0].dur + 0.4) {
    S.segments = S.segments.filter((s) => t <= s.start + s.dur + 0.4);
  }
  if (!S.segments.length && S.speaking && t > S.playHead) {
    S.speaking = false;
    if (S.mode === 'speaking') setMode(S.busy ? 'thinking' : 'idle');
  }
}

// 取当前时刻的口型权重
function mouthAt(t) {
  for (const s of S.segments) {
    if (t >= s.start && t < s.start + s.dur) {
      const idx = (t - s.start) / s.hopSec;
      const i0 = Math.min(s.nFrames - 1, Math.floor(idx));
      const i1 = Math.min(s.nFrames - 1, i0 + 1);
      const k = idx - Math.floor(idx);
      const lerp = (arr) => arr[i0] * (1 - k) + arr[i1] * k;
      const o = lerp(s.open);
      const wa = lerp(s.wA), wi = lerp(s.wI), wu = lerp(s.wU);
      return {
        aa: o * (0.32 + 0.58 * wa) * (1 - 0.4 * wu),
        ih: o * 0.68 * wi,
        ou: o * 0.78 * wu,
        energy: o,
      };
    }
  }
  return { aa: 0, ih: 0, ou: 0, energy: 0 };
}

function toBase64(u8) {
  let out = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    out += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(out);
}

// ---------- WAV ----------
function resampleToWav(arrayBuffer, audioCtx) {
  return audioCtx.decodeAudioData(arrayBuffer.slice(0)).then((buf) => {
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(buf.duration * SAMPLE_RATE)), SAMPLE_RATE);
    const src = off.createBufferSource();
    src.buffer = buf;
    src.connect(off.destination);
    src.start();
    return off.startRendering();
  }).then((rendered) => {
    let data = rendered.getChannelData(0);
    // 掐掉首尾静音，ASR 更快也更准
    let a = 0, b = data.length - 1;
    const th = 0.012;
    while (a < data.length && Math.abs(data[a]) < th) a++;
    while (b > a && Math.abs(data[b]) < th) b--;
    const pad = Math.round(SAMPLE_RATE * 0.12);
    a = Math.max(0, a - pad); b = Math.min(data.length - 1, b + pad);
    if (b - a < SAMPLE_RATE * 0.2) { a = 0; b = data.length - 1; } // 太短就别裁

    const mono = data.subarray(a, b + 1);
    const out = new ArrayBuffer(44 + mono.length * 2);
    const v = new DataView(out);
    const wr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    wr(0, 'RIFF'); v.setUint32(4, 36 + mono.length * 2, true); wr(8, 'WAVE');
    wr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, SAMPLE_RATE, true); v.setUint32(28, SAMPLE_RATE * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    wr(36, 'data'); v.setUint32(40, mono.length * 2, true);
    for (let i = 0; i < mono.length; i++) {
      const s = Math.max(-1, Math.min(1, mono[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return { wav: out, seconds: mono.length / SAMPLE_RATE };
  });
}

// ---------- SSE 解析 ----------
async function* sseLines(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const p = s.slice(5).trim();
      if (p === '[DONE]') return;
      try { yield JSON.parse(p); } catch {}
    }
  }
}

// ---------- 说话 ----------
let ttsChain = Promise.resolve();

function enqueueSpeak(text) {
  ttsChain = ttsChain.then(() => speakOne(text)).catch((e) => {
    console.warn('TTS 失败', e);
    bubble(`TTS 失败：${e.message}`, 'err');
  });
  return ttsChain;
}

async function speakOne(text) {
  if (!text) return;
  AC();
  const ctrl = new AbortController();
  S.ttsAbort = ctrl;
  const res = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: ctrl.signal,
  });
  if (!res.ok) throw new Error((await res.text()).slice(0, 200));

  let first = true;
  const acc = [];
  for await (const j of sseLines(res)) {
    const b64 = j?.choices?.[0]?.delta?.audio?.data ?? j?.choices?.[0]?.message?.audio?.data;
    if (!b64) continue;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    // s16le 小端 → Int16Array
    const pcm = new Int16Array(bytes.length / 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (bytes[i * 2] | (bytes[i * 2 + 1] << 8)) << 16 >> 16;

    if (first) {
      first = false;
      S.tFirstChunk ??= performance.now();
      if (S.tRelease) hud('silence', S.tFirstChunk - S.tRelease, 1200);
      if (S.tTtsSent) hud('tts', S.tFirstChunk - S.tTtsSent, 200);
    }
    // 边到边排：首块一到就开始播，不等整句生成完
    if (pcm.length) { schedulePcm(pcm); acc.push(pcm.length); }
  }
  void acc;
}

// ---------- 一轮对话 ----------
function resetTiming() {
  S.tFirstChunk = undefined; S.tTtsSent = 0;
  for (const k of ['asr', 'ttft', 'sent', 'tts', 'silence']) hud(k, null);
}

async function say(text) {
  if (!text) return;
  S.messages.push({ role: 'assistant', content: text });
  bubble(text, 'her');
  enqueueSpeak(text);
}

async function turn(userText, audioWav) {
  if (S.busy) return;
  S.busy = true;
  S.abort = new AbortController();
  resetTiming();

  try {
    let transcript = userText;

    if (audioWav) {
      setMode('thinking', '听写中…');
      const r = await fetch('/api/asr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wavBase64: audioWav }),
        signal: S.abort.signal,
      });
      const j = await r.json();
      if (j.error) throw new Error('ASR：' + j.error);
      hud('asr', performance.now() - S.tRelease, 200);
      transcript = (j.text || '').trim();
      if (!transcript) {
        bubble('（没听清）', 'me');
        setMode('idle');
        S.busy = false;
        return;
      }
      bubble(transcript, 'me');
    } else {
      bubble(transcript, 'me');
    }

    S.messages.push({ role: 'user', content: transcript });
    setMode('thinking', '思考中…');

    const t0 = performance.now();
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'system', content: SYSTEM }, ...S.messages.slice(-8)],
        maxTokens: 100,
      }),
      signal: S.abort.signal,
    });
    if (!res.ok) throw new Error((await res.text()).slice(0, 200));

    let reply = '';
    let buf = '';
    let firstTokenAt = 0;
    let firstSentenceAt = 0;
    const bubbleEl = bubble('', 'her');
    let sentencesStarted = 0;

    const emit = (s) => {
      const t = s.trim();
      if (!t) return;
      sentencesStarted++;
      if (sentencesStarted === 1) {
        firstSentenceAt = performance.now();
        hud('sent', firstSentenceAt - t0, 999999);
        S.tTtsSent = performance.now();
      }
      enqueueSpeak(t);
    };

    for await (const j of sseLines(res)) {
      const d = j?.choices?.[0]?.delta?.content;
      if (!d) continue;
      if (!firstTokenAt) {
        firstTokenAt = performance.now();
        hud('ttft', firstTokenAt - t0, 500);
      }
      reply += d;
      bubbleEl.textContent = reply;

      buf += d;
      // 先按句末标点切
      let m;
      while ((m = buf.match(/^[\s\S]*?[。！？!?；;\n]+/))) {
        emit(m[0]);
        buf = buf.slice(m[0].length);
      }
      // 太长还没句号，就在逗号处切，别让第一句等太久
      if (buf.length >= 26) {
        const i = Math.max(buf.lastIndexOf('，'), buf.lastIndexOf(','));
        if (i >= 8) { emit(buf.slice(0, i + 1)); buf = buf.slice(i + 1); }
      }
    }
    if (buf.trim()) emit(buf);
    if (reply.trim()) S.messages.push({ role: 'assistant', content: reply });

    S.busy = false;
    await ttsChain;
  } catch (e) {
    if (e.name === 'AbortError') return;
    bubble('出错了：' + e.message, 'err');
    setMode('idle');
    S.busy = false;
  }
}

// ---------- 麦克风 ----------
let micStream = null, recorder = null, recChunks = [];

async function startListening() {
  if (S.busy || A.loadToken === 0) return;
  if (S.speaking) stopSpeaking();           // 打断
  try {
    if (!micStream) {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    }
  } catch (e) {
    bubble('拿不到麦克风权限，用右边的打字按钮', 'err');
    el.typebar.classList.add('show');
    return;
  }
  AC();
  recChunks = [];
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
  recorder = new MediaRecorder(micStream, mime ? { mimeType: mime } : undefined);
  recorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
  recorder.start();
  setMode('listening');
  el.talk.classList.add('on');
  el.talkLabel.textContent = '松开发送';
}

async function stopListening() {
  if (!recorder || recorder.state === 'inactive') return;
  el.talk.classList.remove('on');
  el.talkLabel.textContent = '按住说话';
  const blob = await new Promise((resolve) => {
    recorder.onstop = () => resolve(new Blob(recChunks, { type: recorder.mimeType }));
    recorder.stop();
  });
  S.tRelease = performance.now();
  setMode('thinking', '听写中…');
  if (blob.size < 1200) { setMode('idle'); bubble('太短了，再说一次', 'err'); return; }
  const { wav, seconds } = await resampleToWav(await blob.arrayBuffer(), AC());
  if (seconds < 0.35) { setMode('idle'); bubble('太短了，再说一次', 'err'); return; }
  const b64 = toBase64(new Uint8Array(wav));
  turn(null, b64);
}

// ---------- 交互 ----------
el.talk.addEventListener('pointerdown', (e) => { e.preventDefault(); startListening(); });
el.talk.addEventListener('pointerup', (e) => { e.preventDefault(); stopListening(); });
el.talk.addEventListener('pointercancel', () => stopListening());
el.talk.addEventListener('pointerleave', () => { if (recorder?.state === 'recording') stopListening(); });

// 空格键也可按住说话
addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !e.repeat && document.activeElement.tagName !== 'INPUT') {
    e.preventDefault(); startListening();
  }
});
addEventListener('keyup', (e) => {
  if (e.code === 'Space' && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); stopListening(); }
});

el.stop.addEventListener('click', () => {
  S.abort?.abort();
  S.ttsAbort?.abort();
  stopSpeaking();
  S.busy = false;
  setMode('idle');
});

el.typeToggle.addEventListener('click', () => {
  const on = el.typebar.classList.toggle('show');
  document.body.classList.toggle('typing', on);
  el.typeToggle.classList.toggle('on', on);
  if (on) el.typeInput.focus();
});
el.typeSend.addEventListener('click', sendTyped);
el.typeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendTyped(); });
function sendTyped() {
  const t = el.typeInput.value.trim();
  if (!t) return;
  S.tRelease = 0;
  el.typeInput.value = '';
  if (S.busy) { S.abort?.abort(); S.busy = false; }
  turn(t, null);
}

// ---------- 形象选择 ----------
for (const a of AVATARS) {
  const o = document.createElement('option');
  o.value = a.id; o.textContent = a.label;
  el.picker.appendChild(o);
}
const wanted = new URLSearchParams(location.search).get('a');
el.picker.value = AVATARS.some((a) => a.id === wanted) ? wanted : 'a';
el.picker.addEventListener('change', () => {
  stopSpeaking();
  loadAvatar(el.picker.value).catch((e) => bubble('加载失败：' + e.message, 'err'));
});

// ---------- 主循环 ----------
let last = performance.now();
function tick() {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.05);
  last = now;
  const vrm = A.vrm;

  if (vrm) {
    const t = now / 1000;
    const hum = vrm.humanoid;
    const em = vrm.expressionManager;

    // 呼吸 + 摆头
    const spine = hum?.getNormalizedBoneNode('spine');
    const chest = hum?.getNormalizedBoneNode('chest');
    const neck = hum?.getNormalizedBoneNode('neck');
    const head = hum?.getNormalizedBoneNode('head');

    const breathe = Math.sin(t * 1.05);
    if (spine) spine.rotation.x = breathe * 0.013;
    if (chest) chest.rotation.x = Math.sin(t * 1.05 + 0.5) * 0.010;
    if (neck) {
      const sway = Math.sin(t * 0.42) * 0.035;
      let tilt = 0;
      if (S.mode === 'thinking') {
        A.thinkT = Math.min(1, A.thinkT + dt * 2.4);
        tilt = -0.055 * A.thinkT + Math.sin(t * 1.6) * 0.012;
      } else {
        A.thinkT = Math.max(0, A.thinkT - dt * 3);
        tilt = -0.055 * A.thinkT;
      }
      neck.rotation.y = sway;
      neck.rotation.x = tilt;
    }
    if (head && S.mode === 'listening') head.rotation.x = 0.035;
    else if (head) head.rotation.x = 0;

    // 眨眼
    if (em) {
      A.blinkAt -= dt;
      if (A.blinkAt <= 0 && A.blink === 0) { A.blink = 1; A.blinkAt = 2.4 + Math.random() * 3.6; }
      let blinkV = 0;
      if (A.blink > 0) {
        A.blink = Math.max(0, A.blink - dt * 6.5);
        blinkV = Math.max(0.0001, Math.sin((1 - A.blink) * Math.PI));
      }
      em.setValue('blink', blinkV);
      if (em.getExpression('relaxed')) em.setValue('relaxed', S.mode === 'speaking' ? 0.22 : 0.1);
      if (em.getExpression('happy')) em.setValue('happy', S.mode === 'speaking' ? 0.14 : 0.06);

      // 口型
      prune();
      const m = S.speaking ? mouthAt(AC().currentTime) : { aa: 0, ih: 0, ou: 0, energy: 0 };
      if (!S.speaking) A.mouth += (0 - A.mouth) * 0.22;
      else A.mouth = m.aa;
      const sum = m.aa + m.ih + m.ou;
      const k = sum > 1 ? 1 / sum : 1;
      em.setValue('aa', Math.min(1, m.aa * k * 1.3));
      em.setValue('ih', Math.min(1, m.ih * k * 1.15));
      em.setValue('ou', Math.min(1, m.ou * k * 1.15));

      // 说话时嘴动带动一点下巴/头的微动，看起来不像贴图
      if (neck && S.speaking) neck.rotation.x += m.energy * 0.016 * Math.sin(t * 7.2);
    }

    vrm.update(dt);
    renderer.render(scene, camera);
  }
  requestAnimationFrame(tick);
}

// ---------- 启动 ----------
setMode('idle', '加载形象');
loadAvatar(el.picker.value)
  .then(() => {
    setMode('idle');
    bubble('按住下面的按钮说话，或者用右边打字。想换形象就在左边选。', 'her').classList.add('intro');
  })
  .catch((e) => {
    el.bootText.textContent = '加载失败：' + e.message;
    bubble('形象加载失败：' + e.message, 'err');
  });
requestAnimationFrame(tick);

// 调试用：在控制台看链路状态
globalThis.__S = S;
globalThis.__A = A;

// 预热：第一次请求往往要多花几百毫秒，先空跑一次让链路热起来
setTimeout(() => {
  fetch('/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '嗯' }], maxTokens: 4 }),
  }).catch(() => {});
}, 1200);
