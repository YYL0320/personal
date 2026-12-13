// 数字人医生 · 患者端（瘦身版）
// 链路与 app.js 一致：按住说话 → WAV(24k mono) → /api/asr → /api/chat(SSE) → 分句 → /api/tts(SSE pcm) → 采样精确排队播放 → 口型
// 只去掉界面上的调试件：HUD、形象切换器、暂停键、空格快捷键、控制台句柄。
// 形象用 ?a=<id> 指定，默认 02 号 AvatarSample A（models.json 里最像医生的那个）。

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

const SAMPLE_RATE = 24000;

const AVATARS = [
  { id: 'tsukuyomi', file: 'models/Tsukuyomi.vrm' },
  { id: 'a', file: 'models/AvatarSample_A.vrm' },
  { id: 'vivi', file: 'models/Vivi.vrm' },
  { id: 'shino', file: 'models/Shino.vrm' },
  { id: 'victoria', file: 'models/Victoria.vrm' },
  { id: 'darkness', file: 'models/DarknessShibu.vrm' },
  { id: 'b', file: 'models/AvatarSample_B.vrm' },
  { id: 'base', file: 'models/BaseFemale.vrm' },
];
const DEFAULT_AVATAR = 'a';

const SYSTEM = '你是一位社区医生，正在做高血压随访。规矩：每次最多两句，句子短，像面对面说话；不用敬语堆砌，不用列表，不给具体药量，不劝人自行停药。语气温和但不甜腻。先回应患者说的，再问一个最关键的问题。';

// ---------- DOM ----------
const $ = (s) => document.querySelector(s);
const el = {
  stage: $('#stage'), said: $('#said'), line: $('#line'),
  talk: $('#talk'), hint: $('#hint'),
  typeBtn: $('#typeBtn'), sheet: $('#sheet'), typeInput: $('#typeInput'), typeSend: $('#typeSend'),
  boot: $('#boot'), bootText: $('#bootText'), bootBar: $('#bootBar'),
};

// ---------- 状态 ----------
const S = {
  mode: 'idle',            // idle | listening | thinking | speaking
  messages: [],            // 对话历史
  busy: false,
  ac: null,
  playHead: 0,
  segments: [],
  speaking: false,
  liveSources: new Set(),
  abort: null,
  ttsAbort: null,
};

const HINT = { idle: '按住说话', listening: '松开发送', thinking: '她在想…', speaking: '按一下可以打断' };

function setMode(m, text) {
  S.mode = m;
  // 打字面板开着的时候别把版面推回去，否则输入框会跑到按钮上面
  const typing = el.sheet.classList.contains('show');
  document.body.dataset.mode = typing && m === 'idle' ? 'typing' : m;
  el.hint.textContent = typing && !text ? '打完发出去，她会念给你听' : (text || HINT[m] || HINT.idle);
}

function setSaid(t) {
  el.said.textContent = t;
  el.said.classList.toggle('show', !!t);
}

function setLine(t, isErr) {
  el.line.textContent = t;
  el.line.classList.toggle('show', !!t);
  el.line.classList.toggle('err', !!isErr);
}

// ---------- 场景 ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
el.stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 30);

// 浅色背景要换一套打光：主光偏暖柔，背后一道冷白轮廓，把人从米色墙面上分出来
const keyLight = new THREE.DirectionalLight(0xfff6ea, 1.9); keyLight.position.set(1.2, 2.1, 2.1); scene.add(keyLight);
const fillLight = new THREE.DirectionalLight(0xdfe9ff, 0.8); fillLight.position.set(-2.0, 1.2, 1.4); scene.add(fillLight);
const rimLight = new THREE.DirectionalLight(0xd7e6ff, 0.58); rimLight.position.set(-0.4, 1.9, -2.2); scene.add(rimLight);
scene.add(new THREE.AmbientLight(0xffffff, 0.62));

const A = {
  vrm: null, root: null, head: new THREE.Vector3(0, 1.4, 0),
  blink: 0, blinkAt: 2.2, mouth: 0, thinkT: 0, loadToken: 0,
};

function frame() {
  const w = el.stage.clientWidth, h = Math.max(1, el.stage.clientHeight);
  renderer.setSize(w, h, false);
  const aspect = w / h;
  camera.aspect = aspect;
  // 竖屏宽高比小，肩膀会被切掉，往后退一点
  const z = 1.34 * (aspect >= 0.85 ? 1 : 1 + (0.85 - aspect) * 0.5);
  camera.position.set(0, A.head.y + 0.03, z);
  camera.lookAt(0, A.head.y - 0.12, 0);
  camera.updateProjectionMatrix();
}
new ResizeObserver(frame).observe(el.stage);
frame();

// ---------- 形象 ----------
const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));

async function loadAvatar(id) {
  const item = AVATARS.find((a) => a.id === id) || AVATARS[1];
  const token = ++A.loadToken;
  el.boot.style.display = 'grid';
  el.boot.style.opacity = '1';
  el.bootText.textContent = '正在准备…';
  el.bootBar.style.width = '12%';

  if (A.vrm) {
    scene.remove(A.root);
    VRMUtils.deepDispose(A.vrm.scene);
    A.vrm = null;
  }

  const gltf = await loader.loadAsync(`/${item.file}`);
  if (token !== A.loadToken) return;
  el.bootBar.style.width = '65%';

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
  frame();
  vrm.lookAt.target = camera;

  // 静置是 T-pose，把上臂放下来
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
  setTimeout(() => {
    el.boot.style.opacity = '0';
    setTimeout(() => (el.boot.style.display = 'none'), 440);
  }, 200);
  el.talk.disabled = false;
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
    const data = rendered.getChannelData(0);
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
    setLine('声音没能出来：' + e.message, true);
    setMode('idle');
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

  for await (const j of sseLines(res)) {
    const b64 = j?.choices?.[0]?.delta?.audio?.data ?? j?.choices?.[0]?.message?.audio?.data;
    if (!b64) continue;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    // s16le 小端 → Int16Array
    const pcm = new Int16Array(bytes.length / 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (bytes[i * 2] | (bytes[i * 2 + 1] << 8)) << 16 >> 16;
    // 边到边排：首块一到就开始播，不等整句生成完
    if (pcm.length) schedulePcm(pcm);
  }
}

// ---------- 一轮对话 ----------
async function turn(userText, audioWav) {
  if (S.busy) return;
  S.busy = true;
  S.abort = new AbortController();
  setLine('');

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
      if (j.error) throw new Error('没听清（' + j.error + '）');
      transcript = (j.text || '').trim();
      if (!transcript) {
        setSaid('');
        setMode('idle', '没听清，再说一次');
        S.busy = false;
        return;
      }
    }
    setSaid(transcript);

    S.messages.push({ role: 'user', content: transcript });
    setMode('thinking', '她在想…');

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
    const emit = (s) => {
      const t = s.trim();
      if (t) enqueueSpeak(t);
    };

    for await (const j of sseLines(res)) {
      const d = j?.choices?.[0]?.delta?.content;
      if (!d) continue;
      reply += d;
      setLine(reply);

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
    else setMode('idle');

    S.busy = false;
    await ttsChain;
  } catch (e) {
    if (e.name === 'AbortError') return;
    setLine('出了点问题：' + e.message, true);
    setMode('idle');
    S.busy = false;
  }
}

// ---------- 麦克风 ----------
let micStream = null, recorder = null, recChunks = [], wantListen = false;

async function startListening() {
  if (S.busy || A.loadToken === 0) return;
  wantListen = true;
  if (S.speaking) stopSpeaking();           // 打断
  try {
    if (!micStream) {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    }
  } catch (e) {
    wantListen = false;
    setMode('idle', '没有麦克风，就打字吧');
    openSheet();
    return;
  }
  AC();
  recChunks = [];
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
  recorder = new MediaRecorder(micStream, mime ? { mimeType: mime } : undefined);
  recorder.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
  recorder.start();
  // 刚拿到权限就被松手了（等授权时按快照常发生），别留一个永远在录的 recorder
  if (!wantListen) { stopListening(); return; }
  setMode('listening');
  el.talk.classList.add('on');
}

async function stopListening() {
  wantListen = false;
  if (!recorder || recorder.state === 'inactive') return;
  el.talk.classList.remove('on');
  try {
    const blob = await new Promise((resolve) => {
      recorder.onstop = () => resolve(new Blob(recChunks, { type: recorder.mimeType }));
      recorder.stop();
    });
    setMode('thinking', '听写中…');
    if (blob.size < 1200) { setMode('idle', '太短了，再说一次'); return; }
    const { wav, seconds } = await resampleToWav(await blob.arrayBuffer(), AC());
    if (seconds < 0.35) { setMode('idle', '太短了，再说一次'); return; }
    turn(null, toBase64(new Uint8Array(wav)));
  } catch (e) {
    setMode('idle', '录音出了问题：' + e.message);
  }
}

// ---------- 交互 ----------
el.talk.addEventListener('pointerdown', (e) => { e.preventDefault(); startListening(); });
el.talk.addEventListener('pointerup', (e) => { e.preventDefault(); stopListening(); });
el.talk.addEventListener('pointercancel', () => stopListening());
el.talk.addEventListener('pointerleave', () => { if (recorder?.state === 'recording') stopListening(); });

// 说到一半按按钮：直接打断，不用先点暂停
el.talk.addEventListener('click', () => {
  if (S.speaking && !S.busy) { stopSpeaking(); setMode('idle'); }
});

function openSheet() {
  el.sheet.classList.add('show');
  document.body.dataset.mode = 'typing';
  el.hint.textContent = '打完发出去，她会念给你听';
  el.typeInput.focus();
}

function closeSheet() {
  el.sheet.classList.remove('show');
  el.typeInput.blur();
  setMode(S.busy ? 'thinking' : (S.speaking ? 'speaking' : 'idle'));
}

el.typeBtn.addEventListener('click', () => {
  el.sheet.classList.contains('show') ? closeSheet() : openSheet();
});

el.typeSend.addEventListener('click', sendTyped);
el.typeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendTyped(); });

function sendTyped() {
  const t = el.typeInput.value.trim();
  if (!t) return;
  el.typeInput.value = '';
  closeSheet();
  if (S.busy) { S.abort?.abort(); S.ttsAbort?.abort(); stopSpeaking(); S.busy = false; }
  turn(t, null);
}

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

      // 说话时嘴动带动一点颈部微动，看起来不像贴图
      if (neck && S.speaking) neck.rotation.x += m.energy * 0.016 * Math.sin(t * 7.2);
    }

    vrm.update(dt);
    renderer.render(scene, camera);
  }
  requestAnimationFrame(tick);
}

// ---------- 启动 ----------
const wanted = new URLSearchParams(location.search).get('a');
setMode('idle');
loadAvatar(AVATARS.some((a) => a.id === wanted) ? wanted : DEFAULT_AVATAR)
  .then(() => {
    setMode('idle');
    setLine('您好，我是您的社区医生。这几天血压量了吗？');
  })
  .catch((e) => {
    el.bootText.textContent = '加载失败：' + e.message;
    setLine('形象没能加载出来：' + e.message, true);
  });
requestAnimationFrame(tick);

// 预热：第一次请求往往要多花几百毫秒，先空跑一次让链路热起来
setTimeout(() => {
  fetch('/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '嗯' }], maxTokens: 4 }),
  }).catch(() => {});
}, 1200);
