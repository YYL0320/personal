# L0-A 记录：数字人语音链路最小闭环（已转正）

这套东西原本在 `poc/`，2026-12-06 **已转正为项目地基**，按层归位到根目录：

- `app/` — 闭环应用：对着网页说话，她回话，口型跟音频走
- `avatar/` — 形象层：8 个候选形象与授权清单
- `tools/probe/` — L0-A 探测台

本文件只保留 L0-A 的验证结论和踩坑记录，**代码本体在根目录对应位置**。结论同步进 `docs/main/README.md`。

方案依据：`docs/main/v0.2-数字人医生总方案.md` §9 L0-A。

## 目录

```
app/                       闭环应用
├── server.mjs             静态资源 + 三个接口转发（Key 只在服务端）
├── .env                   MIMO_API_KEY（不进版本库）
└── public/                index.html / app.js

avatar/                    形象候选页（8 个 VRM，本地渲染，可拖动）
├── index.html
├── models.json            候选清单：名字 / 授权 / 来源 / 一句话判断
├── models/*.vrm           模型本体（不进版本库，见 download-models.sh）
└── scripts/               serve.mjs（静态服务器）、inspect-models.mjs（读 VRM 授权）

tools/probe/               离线探测
├── probe.mjs              L0-A 探测：ASR / LLM / TTS / 首包 / 并发
└── results/               每次跑完落一份 JSON + 一条可试听的 wav
```

## 0. 闭环应用（`app/`）

```bash
cd app
node server.mjs              # → http://localhost:5180
```

- **按住说话**（或空格键）→ 松手 → ASR → LLM 流式 → 分句 → TTS 流式 → 边到边播放 → 口型同步。
- 没有麦克风就点右侧键盘图标打字，后面链路完全一样。
- 左上角切换 8 个形象，编号与 `avatar/` 一致（可用 `?a=tsukuyomi` 直达）。
- 右上角实时显示链路各段延迟，**这是这套链路唯一真正的产出**。
- 她说话时按下去就是打断。

实现要点（踩过的坑都在这）：

| 环节 | 做法 | 为什么 |
|---|---|---|
| 采音 | MediaRecorder（webm/opus）→ `decodeAudioData` → OfflineAudioContext 重采样到 24kHz → 手写 WAV | ASR 只吃 WAV；顺便掐掉首尾静音 |
| 上传 | base64 分块编码（`String.fromCharCode` 分 32KB 段） | 一次性 spread 400KB 会爆栈 |
| ASR | 非流式，一次请求 | partial 在 650ms 一次性到齐，没有抢先的价值 |
| LLM | SSE 流式，`thinking:{type:'disabled'}`，`max_tokens=100` | 模型写长了会变三句，不如限死 |
| 分句 | 遇 `。！？；\n` 即发；超过 26 字在逗号处切 | 首句越短，开口越早 |
| TTS | `stream:true` + `audio.format=pcm`，**逐块入队** | 整句生成完再播会把流式收益全丢掉（差 0.8–1.5s） |
| 播放 | `AudioBufferSourceNode.start(playHead)` 采样精确排队 | 块与块之间不能有缝 |
| 口型 | 每 10ms 一帧：RMS 做张嘴，三段频带占比分 `aa/ih/ou` | 不用 ASR 音素，也不依赖 TTS 返回时间戳 |

口型这条要多说一句：**VRM 的 `aa` 形变幅度是模型自带的**，改不了。同一个 `aa=1`，AvatarSample A 是个小扁椭圆，Tsukuyomi 是明显的圆张口。要更强只能换模型或自己改 blendshape，不要指望调代码。

## 1. 形象候选页

```bash
cd avatar
node scripts/serve.mjs        # → http://localhost:5173
```

- 8 个模型全部**本地渲染**（three.js 0.187 + @pixiv/three-vrm 3.6.1），不依赖任何形象服务。
- 每个卡片可拖动转视角；点一下选中，底部栏显示编号和授权。
- VRM 必须走 http 加载，`file://` 会被 CORS 拦掉，别直接双击 index.html。
- 模型文件 148MB，不进 git。新克隆先跑 `bash download-models.sh`。

### 候选与授权

| # | 模型 | 授权 | 能不能商用 | 来源 |
|---|---|---|---|---|
| 01 | Tsukuyomi-chan（つくよみちゃん） | 官方角色条款 | 能，**需署名** | tyc.rei-yumesaki.net |
| 02 | AvatarSample A | VRoid 样例条款 | 能，免署名 | hub.vroid.com |
| 03 | Vivi（AvatarSample E） | CC0 | 能，无限制 | opengameart.org |
| 04 | Sendagaya Shino | CC0 | 能，无限制 | madjin/vrm-samples |
| 05 | Victoria Rubin（G） | CC0 | 能，无限制 | opengameart.org |
| 06 | Darkness Shibu（D） | CC0 | 能，无限制 | madjin/vrm-samples |
| 07 | AvatarSample B | VRoid 样例条款 | 能，免署名 | hub.vroid.com |
| 08 | VRoid Base Female | CC0 | 能，无限制 | opengameart.org |

两条说明，别在选型时踩：

1. **2026 年新出的美少女 VRM 大多在 BOOTH / nizima 卖**，授权普遍是「个人使用、禁止再配布、禁止商用」。这类不能进候选池——不是钱的问题，是分发和修改都不允许。
2. 授权以**文件内嵌的 VRM meta**为准，不以发布页文案为准。`node scripts/inspect-models.mjs` 会把每个文件的 licenseUrl / 商用 / 再配布打印出来。选定的那个，交付前还要再核一遍。

## 2. 离线探测（`tools/probe/`）

```bash
cd tools/probe
MIMO_API_KEY=sk-xxx node probe.mjs          # 3 轮主链路 + TTS 并发
MIMO_API_KEY=sk-xxx node probe.mjs --quick  # 只跑 1 轮
MIMO_API_KEY=sk-xxx node probe.mjs --tts "文本"     # 单测 TTS，落一条 wav 可试听
MIMO_API_KEY=sk-xxx node probe.mjs --asr a.wav      # 单测 ASR
```

口径（红线来自 v0.2 §9）：

| 指标 | 定义 | 红线 |
|---|---|---|
| ASR 终稿 | 最后一段音频发出 → 转写返回 | < 200ms |
| LLM 首 token | 转写发出 → 第一个 token | < 500ms |
| TTS 首包 | 首句文本发出 → 第一个音频块 | < 200ms |
| 松手到开口 | 以上三段相加（真重叠） | **< 1200ms** |
| TTS 并发 | 3 句同时合成，返回乱序后能否按 seq 重排 | 必须可重排 |

> 第一版 `probe.mjs` 的口径是错的：TTS 走非流式，量成了「整段生成耗时」；LLM 用了 `mimo-v2.6-flash`。现在的版本量的是**首包**，并且链路是真重叠。

## 3. 实测结论（2026-12-06）

| 环节 | 中位 | 最差 | 红线 | 判定 |
|---|---|---|---|---|
| ASR 终稿 | 712ms | 925ms | 200ms | FAIL |
| LLM 首 token | 275ms | 1124ms | 500ms | FAIL（尾部） |
| TTS 首包 | 637ms | 1524ms | 200ms | FAIL |
| 松手到开口 | 1787ms | 3438ms | 1200ms | FAIL |

真浏览器复测（真实语音输入）：松手到开口 **2285ms** = ASR 1112 + LLM 首句 316 + TTS 首包 856 + 前端编解码 106。

四条硬结论：

1. ASR 与 TTS 的首包是**服务端物理下限**，代码优化不掉。ASR 对音频长度不敏感（2s→568ms / 8s→702ms）；TTS 首包最短 542ms。
2. `mimo-v2.6-flash` **不能用于对话**：关思考后 TTFT 中位 701ms、尾部到 9.6s。换 `mimo-v2.6-pro-ultraspeed` 后中位 569ms、最差 1107ms。
3. ASR **不是真流式**：partial 在 650–700ms 一次性到齐，没法用它抢跑 LLM。
4. TTS 并发 **不保序**（完成序 `0→2→1`），必须按 seq 自己排。

## 4. 下一步

1. `docs/main` 决定：把 1200ms 放宽到 2000ms（配"思考态"视觉补偿），还是换供应商。
2. 形象层选型（L0-B）：选定形象后测首帧、打断、三平台。
