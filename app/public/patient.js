// 数字人医生 · 患者端（瘦身版）
// 链路：按住说话 → WAV(24k mono) → /api/asr → /api/session/turn（harness 回合）→ 分句 → /api/tts(SSE pcm) → 采样精确排队播放 → 口型
// 只去掉界面上的调试件：HUD、形象切换器、暂停键、空格快捷键、控制台句柄。
// 形象用 ?a=<id> 指定，默认 02 号 AvatarSample A（models.json 里最像医生的那个）。

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { createLipSyncPlayer } from '/lipsync/player.mjs';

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

// 回合走服务端会话接口（app-mount）：`/api/session/open` 开/续会话，`/api/session/turn` 跑 harness 回合。
// 刷新页面不丢上下文：30 分钟内重开复用同一 session，最近 6 轮从 patient-store 里取。

const DEFAULT_GREETING = '您好，我是您的社区医生。这几天血压量了吗？';
const PATIENT_ID = 'p_default'; // 演示账户：真实身份接入前固定一个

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
  sessionId: null,         // 服务端 30 分钟会话单元
  busy: false,
  ac: null,
  speaking: false,
  abort: null,
  ttsAbort: null,
  warmthTier: 1,           // 本回合温度档（服务端估好随回合返回；TTS 只认它）
  pendingNewTurn: false,   // 新一轮助手回复的第一句开流前抬 turnId（口型按 turnId 门控）
  lastTurnNo: null,        // 上一回合号：打断时用它让服务端只取消这一回合的未提交写入
};

let LP = null; // 口型播放 / 渲染适配（首次出声时创建，AudioContext 为时钟与声源）

const HINT = { idle: '按住说话', listening: '松开发送', thinking: '她在想…', speaking: '按一下可以打断' };

function setMode(m, text) {
  S.mode = m;
  LP?.setState(m);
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
  gltf: null, avatarId: null,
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
  A.gltf = gltf;
  A.avatarId = item.id;
  vrm.update(0);
  if (LP) attachMouth(); // 换脸：重建口型写入器并换该模型标定表

  el.bootBar.style.width = '100%';
  setTimeout(() => {
    el.boot.style.opacity = '0';
    setTimeout(() => (el.boot.style.display = 'none'), 440);
  }, 200);
  el.talk.disabled = false;
  return vrm;
}

// ---------- 口型（M006：文本定形 + 声学门控 + 流式自对齐 + 四档降级） ----------
const AC = () => {
  if (!S.ac) S.ac = new (window.AudioContext || window.webkitAudioContext)();
  if (S.ac.state === 'suspended') S.ac.resume();
  return S.ac;
};

// 创建口型播放适配并挂上当前形象的表情写入器（首次出声时才建 AudioContext）
function initLipsync() {
  if (!LP) {
    LP = createLipSyncPlayer({ audioContext: AC() });
    attachMouth();
    LP.setState(S.mode);
  }
  return LP;
}

function attachMouth() {
  if (!LP || !A.vrm) return;
  LP.setModel(A.avatarId || 'a');
  const info = LP.attach({ expressionManager: A.vrm.expressionManager, vrm: A.vrm, gltf: A.gltf });
  if (!info.valid) console.warn('当前模型的 5 个元音通道不全：', info.missing.join(', '));
}

// 打断 / 停止：停掉已排程音源、引擎清句、口型归零（turnId 递增，迟到分片作废）
function stopSpeaking() {
  LP?.interrupt();
  S.speaking = false;
  A.mouth = 0;
}

// 音频播完或中断后把界面从「在说」切回去
function prune() {
  if (!LP) return;
  if (S.speaking && !LP.isPlaying()) {
    S.speaking = false;
    if (S.mode === 'speaking') setMode(S.busy ? 'thinking' : 'idle');
  }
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

// ---------- SSE 解析（TTS 流）----------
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

// ---------- 分句 ----------
// 回合接口一次给全文本（v1 非流式），按句末标点切开逐句送 TTS；没有标点的长句整句送。
function splitSentences(text) {
  return String(text)
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------- 说话 ----------
let ttsChain = Promise.resolve();
// 句队列代号：打断时 +1，队列里还没开播的句子看到代号变了就不再出声（`M011` §6.10.4）
let ttsGen = 0;

function enqueueSpeak(text) {
  const gen = ttsGen;
  ttsChain = ttsChain.then(() => {
    if (gen !== ttsGen) return; // 已被打断：队列里剩下的句子不再播
    return speakOne(text);
  }).catch((e) => {
    if (e?.name === 'AbortError') return;
    console.warn('TTS 失败', e);
    setLine('声音没能出来：' + e.message, true);
    setMode('idle');
  });
  return ttsChain;
}

// 清句队列：还没开播的句子全部作废，正在播的立即停
function clearSpeechQueue() {
  ttsGen += 1;
  ttsChain = Promise.resolve();
  S.ttsAbort?.abort();
  stopSpeaking();
}

// 通知服务端取消该回合（只丢未提交的 outbox 条目；已落库的写入不回滚）
function cancelTurnOnServer(turnNo) {
  if (!S.sessionId) return;
  fetch('/api/session/turn/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: S.sessionId, turn_no: turnNo ?? S.lastTurnNo }),
  }).catch(() => {});
}

// 新按下即打断：停请求、清队列、停播报、通知服务端
function interruptTurn() {
  S.abort?.abort();
  clearSpeechQueue();
  cancelTurnOnServer();
  S.busy = false;
}

async function speakOne(text) {
  if (!text) return;
  const lp = initLipsync();
  // 新一轮助手回复：第一句开流前抬 turnId（上一轮残余音源停掉、引擎清句）
  if (S.pendingNewTurn) { S.pendingNewTurn = false; lp.beginTurn(); }
  // TTS 与口型共用同一份 read-form 文本（数字 / 单位 / 缩写归一化只做一次）
  const sent = lp.beginSentence(text);
  if (!sent) return;

  const ctrl = new AbortController();
  S.ttsAbort = ctrl;
  const res = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 只传档位：语气由服务端按人设元数据映射（`M011` §6.7.1），不传自由文本
    body: JSON.stringify({ text: sent.readForm, warmth_tier: S.warmthTier ?? 1 }),
    signal: ctrl.signal,
  });
  if (!res.ok) throw new Error((await res.text()).slice(0, 200));

  let seq = 0;
  for await (const j of sseLines(res)) {
    const b64 = j?.choices?.[0]?.delta?.audio?.data ?? j?.choices?.[0]?.message?.audio?.data;
    if (!b64) continue;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    // s16le 小端 → Int16Array
    const pcm = new Int16Array(bytes.length / 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (bytes[i * 2] | (bytes[i * 2 + 1] << 8)) << 16 >> 16;
    // 边到边排：首块一到就开始播，不等整句生成完；同一片同时进引擎做时间轴
    if (pcm.length) {
      const r = lp.pushChunk(sent.sentenceId, seq++, pcm);
      if (r.stale) return; // 已被打断：这一句不再入引擎、不再出声
      if (r.scheduled && !S.speaking) { S.speaking = true; setMode('speaking'); }
    }
  }
  lp.endAudio(sent.sentenceId);
}

// ---------- 回合请求 ----------
async function postTurn(text) {
  const res = await fetch('/api/session/turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: S.sessionId, text }),
    signal: S.abort?.signal,
  });
  const j = await res.json().catch(() => ({}));
  return { res, j };
}

// ---------- 一轮对话 ----------
async function turn(userText, audioWav) {
  if (S.busy) return;
  S.busy = true;
  S.abort = new AbortController();
  S.pendingNewTurn = true; // 这一轮助手回复开流时抬 turnId（口型与音频按回合隔离）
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

    setMode('thinking', '她在想…');
    if (!S.sessionId) await openSession();
    if (!S.sessionId) throw new Error('会话没打开');

    let { res, j } = await postTurn(transcript);
    if (!res.ok && (j.code === 'session_closed' || j.code === 'session_missing')) {
      // 30 分钟到点或会话被回收：开一个新单元，把这句话交给新一轮
      S.sessionId = null;
      if (await openSession()) ({ res, j } = await postTurn(transcript));
    }
    if (!res.ok) throw new Error(j.error || '回合没跑完');
    if (j.aborted) {
      S.busy = false;
      return;
    }

    const reply = String(j.text ?? '').trim();
    if (!reply) throw new Error('她这次没说出话');
    S.lastTurnNo = Number.isInteger(j.turn_no) ? j.turn_no : null;
    // 温度档随回合固定：本回合所有句子用同一档，句子之间不漂移
    S.warmthTier = Number.isInteger(j.warmth_tier) ? j.warmth_tier : 1;
    setLine(reply);
    for (const sentence of splitSentences(reply)) enqueueSpeak(sentence);

    if (j.ended) el.hint.textContent = '今天先聊到这儿';
    else if (j.closing) el.hint.textContent = '快结束了，还有什么想说的吗';

    S.busy = false;
    await ttsChain;
  } catch (e) {
    if (e.name === 'AbortError') {
      S.busy = false;
      return;
    }
    setLine('出了点问题：' + e.message, true);
    setMode('idle');
    S.busy = false;
  }
}

// ---------- 麦克风 ----------
let micStream = null, recorder = null, recChunks = [], wantListen = false;

async function startListening() {
  if (A.loadToken === 0) return;
  // 正忙或在说话时按下：打断这一轮（停请求、清句队列、通知服务端取消）
  if (S.busy || S.speaking) interruptTurn();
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
  if (S.speaking && !S.busy) { interruptTurn(); setMode('idle'); }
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
  if (S.busy) interruptTurn();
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

      // 口型：引擎输出（5 元音 + 微笑牵制）由 player 写进当前模型的表情通道
      let lipEnergy = 0;
      if (LP) {
        const lf = LP.frame();
        lipEnergy = lf.energy ?? 0;
        A.mouth = lf.A ?? 0;
      }
      prune();

      // 说话时嘴动带动一点颈部微动，看起来不像贴图
      if (neck && S.speaking) neck.rotation.x += lipEnergy * 0.016 * Math.sin(t * 7.2);
    }

    vrm.update(dt);
    renderer.render(scene, camera);
  }
  requestAnimationFrame(tick);
}

// ---------- 会话 ----------
// 打开或续接服务端 30 分钟会话单元：刷新/重开页面在 30 分钟内是同一 session，
// 最近 6 轮由 patient-store 提供，模型才不会「上次」「记得」地编。
async function openSession() {
  try {
    const r = await fetch('/api/session/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patient_id: PATIENT_ID }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.session_id) throw new Error(j.error || '会话没能打开');
    S.sessionId = j.session_id;
    setLine(j.opener || DEFAULT_GREETING);
    return j;
  } catch (e) {
    setLine('会话没能打开：' + e.message, true);
    return null;
  }
}

// ---------- 启动 ----------
const wanted = new URLSearchParams(location.search).get('a');
setMode('idle');
loadAvatar(AVATARS.some((a) => a.id === wanted) ? wanted : DEFAULT_AVATAR)
  .then(async () => {
    setMode('idle');
    await openSession();
  })
  .catch((e) => {
    el.bootText.textContent = '加载失败：' + e.message;
    setLine('形象没能加载出来：' + e.message, true);
  });
requestAnimationFrame(tick);
