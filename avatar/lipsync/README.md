# avatar/lipsync —— 口型同步引擎（M006）

对应设计：[`docs/design/M006-口型同步-v0.1.md`](../../docs/design/M006-口型同步-v0.1.md)（`DRAFT`）。
只服务**本地渲染 VRM 路径**（`avatar/models/` 的 8 个候选）。`displacementMm` 已由 `lipsync-calibrate.mjs` 实测回填（2026-12-17）；元音均衡系数与微笑牵制系数仍是初始值，`calibrated: false`，待 L0-B 主观标定后翻 `true`。

## 文件

| 文件 | 作用 |
|---|---|
| `readform.mjs` | 读法归一化：数字 / 百分比 / 单位 / 英文缩写 / 标签剥离 / 药名与读数读法 → 可直接送 TTS 的文本 |
| `pinyin.mjs` | 拼音声韵拆解（`data/` 三份词典 + 多音字 / `j q x y + u`→`ü` / 复韵母 / 鼻韵尾 / 兜底） |
| `shape.mjs` | 音节 → 5 元音（`A I U E O`）形状：声母起音、双唇预闭合、句尾收束、连读微收、复韵母滑动区间 |
| `audio.mjs` | 声学特征：分帧（默认 24kHz / 10ms）、能量 + 高频差分、95 分位归一、门限、三频段 → 元音权重 |
| `align.mjs` | 流式在线自对齐：在已到达音频上做 DP，提交边界不回跳，失败判定 `ended_without_full_alignment` / `no_commit_over_500ms` |
| `timestamps.mjs` | 可选时间戳适配器（外部词级时间戳 → 音节区间；跨片合并 / 汇总行幂等 / 多字词拆字 / 标点强制闭嘴） |
| `engine.mjs` | 口型引擎本体：四档时间源切换、打断 `turnId`、门控与预排、平滑、保底张度、均衡与上限、微笑牵制、模拟口型、诊断 |
| `channels.mjs` | VRM 0.x / 1.0 通道映射与写入器。**运行时按模型实际可写的预设名探测并回退**：three-vrm 3.x 把 VRM 0.x 文件的预设名归一成 VRM 1.0 预设名（8 个候选 `metaVersion=0`，但 `expressionManager` 只有 `aa/ih/ou/ee/oh` + `relaxed/happy`），所以最终以 `aa/ih/...` 写入 |
| `player.mjs` | 浏览器适配：`createLipSyncPlayer` 把引擎接到 WebAudio 排程（`AudioContext` 时钟）与 VRM 表情写入；对外的口型入口就是它 |
| `config.mjs` / `load.mjs` | 配置分层（全局 `config.json` + 每模型 `calibration.json`）与深合并 / 读 JSON |
| `config.json` | 引擎默认参数（唯一来源，代码不复制常量；改数值只改这里） |
| `calibration.json` | 每模型标定表：通道映射（按 VRM 版本）、元音均衡系数、微笑牵制系数、位移实测值 `displacementMm` |
| `data/*.json` | 拼音词典（`pinyin-single` / `pinyin-phrases` / `meds-pinyin`） |
| `debug.html` | 调试台（`/lipsync/debug.html`）：换模型 / 模拟朗读 / 元音测试 / 真实 TTS / 频谱兜底 / 打断 / 幅度 0.5×–1.5× / 偏移 ±120ms / 强制频谱 + 诊断 HUD |
| `test/*.test.mjs` | 单测 57 条（Node 内置 `node --test`） |

一次性探测脚本放 `avatar/scripts/`（不属于运行时代码）：

- `inspect-models.mjs`：打印 VRM 版本与授权信息；
- `lipsync-calibrate.mjs`：量每模型 `A I U E O fun joy` 在 100% 权重下的最大顶点位移（mm），`--write` 写回 `calibration.json` 的 `displacementMm`；
- `serve.mjs`：只托管 `avatar/` 的静态服务器（`/models/...` 在本目录下；调试台请走 `app/server.mjs`，见下）。

## 四档时间源（按句生效，失败逐级降级）

1. **自对齐**（默认）：同源文本 `readForm` 定音节与读法，实时音频能量 / 三频段定节奏。TTS 返回 PCM 流即可，不依赖词级时间戳。
2. **时间戳适配器**：外部给出词级时间戳时走 `timestamps.mjs`。
3. **三频段频谱兜底**：无文本或自对齐失败时，用声学特征直接推 5 元音（`forceSpectrum` 可强制走这档）。
4. **模拟口型**：无音频时按音节节拍出形（调试台 / 无网络演示）。

降级是**按句**的：某句失败只降级该句，下一句仍回到第 1 级（有文本时）。打断 / 新一轮通过 `turnId` 门控：`interrupt()` / `beginTurn()` 抬 `turnId`，旧 turn 的迟到分片直接丢弃。

## 浏览器接入

主链路在 `app/public/app.js`、`app/public/patient.js`：

```js
import { createLipSyncPlayer } from '/lipsync/player.mjs';

const lp = createLipSyncPlayer({ audioContext: ac, modelId });   // 首次点击手势后建
lp.attach({ expressionManager: vrm.expressionManager, vrm, gltf });  // 换脸时重建写入器
lp.setState('speaking');
const sent = lp.beginSentence(text);       // 返回 { sentenceId, readForm, level, timeSource }
lp.pushChunk(sent.sentenceId, seq++, pcm); // Int16Array / Float32Array，按 seq 重排；同一份 readForm 交给 TTS
lp.endAudio(sent.sentenceId);
// 每帧：const f = lp.frame();  f 里是 A/I/U/E/O 形状与能量
```

- `readForm` 与引擎音节同源，TTS 必须念 `sent.readForm`，否则自对齐和目标形状对不上。
- 调试控件只放 `/lipsync/debug.html`，**患者页面不出现任何调试控件**。

## 调试台

通过 `app/server.mjs` 打开（`/api/tts`、`/models/...`、`/lipsync/...` 同一服务下有）：

```bash
node app/server.mjs            # http://localhost:5180/lipsync/debug.html
```

- 右上调试台可通过 `app/public/index.html` 链接进入；「真实 TTS」按钮需要服务端 `/api/tts` 可用（缺密钥时用「频谱兜底」或「模拟朗读」）。
- 「频谱兜底」合成音频以 `{silent: true}` 排程，不出声但走完整引擎链路，强制第 3 级。
- 「元音测试」走 `config.json` 的 `vowelTest`（「啊，一，乌，诶，哦，八，木。」），按模拟口型 180ms 节拍出形，用于 §2.3 的主观标定。

## 标定流程（M006 §2.3）

1. 跑 `node avatar/scripts/lipsync-calibrate.mjs --write` 更新各模型 `displacementMm`（代码不改）。
2. 用调试台「元音测试」逐模型看 5 元音视觉强度，按需改该模型 `balance`（初始 A 1.22 / I 1.25 / U 0.94 / E 1.05 / O 0.84）。
3. 看微笑基线下的可见位移损失，调 `smileSuppress` / `smileBaseline`（初始 0.8 / 0.1）。
4. 标完后把对应条目的 `calibrated` 置 `true`，并同步 `config.json` / `calibration.json` 的 `meta.calibrated`。

## 单测

从仓库根运行（不要在 `lipsync/` 目录里跑）：

```bash
node --test avatar/lipsync/test/*.test.mjs
```

覆盖：读法归一化 / 拼音声韵 / 形状与起音 / 声学门控与三频段 / 自对齐（边界、停顿、失败、不回跳）/ 时间戳适配器 / 配置与标定 / 引擎（打断、重排、四档降级、预排、幅度、均衡、上限、微笑）/ 播放器（WebAudio 假上下文排程、VRM 写入）。

## 边界

- 拼音声韵与声母起音表是中文专用；换语言需换「音素 → 5 元音」映射。
- 排程示例：`playHead < now + 0.03` 时 `playHead = now + 0.07`，音频 `start = playHead`；前瞻 `tq = 播放时钟 + 80ms − (baseLatency + outputLatency)`。
- 患者页面不放调试旋钮；`debugScale` 在通道上限之前并入幅度，上限恒生效（单通道 ≤0.96、总和 ≤1.06）。
