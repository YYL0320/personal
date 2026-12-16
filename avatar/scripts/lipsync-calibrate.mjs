// 按 M006 §2.3 量每模型口型位移：读 GLB/VRM 的 morph target，算 100% 权重下顶点最大位移（mm）。
// 输出 calibration.json 里 displacementMm 的口径：位移向量长度 ×（blendShape 权重 / 100）× 1000。
// 用法：
//   node avatar/scripts/lipsync-calibrate.mjs            # 打印表格
//   node avatar/scripts/lipsync-calibrate.mjs --write    # 写回 avatar/lipsync/calibration.json 的 displacementMm
//
// 只支持 VRM 0.x（blendShapeMaster.blendShapeGroups）；8 个候选都是 0.x，VRM 1.0 的 expressions 另算。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const modelsDir = join(here, '..', 'models');
const calibrationPath = join(here, '..', 'lipsync', 'calibration.json');

// 文件名 → calibration.json models 的键（与 avatar/lipsync/debug.html 的 MODEL_LIST 对齐）
const MODEL_IDS = {
  'Tsukuyomi.vrm': 'tsukuyomi',
  'AvatarSample_A.vrm': 'a',
  'Vivi.vrm': 'vivi',
  'Shino.vrm': 'shino',
  'Victoria.vrm': 'victoria',
  'DarknessShibu.vrm': 'darkness',
  'AvatarSample_B.vrm': 'b',
  'BaseFemale.vrm': 'base',
};
const PRESETS = { a: 'A', i: 'I', u: 'U', e: 'E', o: 'O', fun: 'fun', joy: 'joy' };

function readGlb(file) {
  const buf = readFileSync(file);
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('不是 GLB');
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  let bin = null;
  const off = 20 + jsonLen;
  if (off + 8 <= buf.length) {
    const binLen = buf.readUInt32LE(off);
    if (buf.readUInt32LE(off + 4) === 0x004e4942) bin = buf.subarray(off + 8, off + 8 + binLen);
  }
  return { json, bin };
}

function positions(gltf, bin, accessorIdx) {
  const acc = gltf.accessors[accessorIdx];
  const bv = gltf.bufferViews[acc.bufferView];
  const stride = bv.byteStride || 12;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const out = new Array(acc.count);
  for (let k = 0; k < acc.count; k++) {
    const o = base + k * stride;
    out[k] = [bin.readFloatLE(o), bin.readFloatLE(o + 4), bin.readFloatLE(o + 8)];
  }
  return out;
}

function measure(file) {
  const { json, bin } = readGlb(file);
  const vrm = json.extensions?.VRM;
  if (!vrm?.blendShapeMaster) throw new Error('只支持 VRM 0.x（缺 blendShapeMaster）');
  const res = {};
  for (const g of vrm.blendShapeMaster.blendShapeGroups || []) {
    const key = PRESETS[g.presetName];
    if (!key) continue;
    let max = 0;
    for (const bind of g.binds || []) {
      const mesh = json.meshes?.[bind.mesh];
      const w = (bind.weight ?? 100) / 100;
      for (const prim of mesh?.primitives || []) {
        const target = prim.targets?.[bind.index];
        const posAcc = target?.POSITION;
        if (posAcc === undefined) continue;
        const delta = positions(json, bin, posAcc);
        for (const [dx, dy, dz] of delta) {
          const d = Math.hypot(dx, dy, dz) * w * 1000;
          if (d > max) max = d;
        }
      }
    }
    res[key] = +max.toFixed(2);
  }
  return res;
}

const write = process.argv.includes('--write');
const calibration = JSON.parse(readFileSync(calibrationPath, 'utf8'));
const files = readdirSync(modelsDir).filter((f) => f.endsWith('.vrm')).sort();
let unknown = 0;

for (const file of files) {
  const id = MODEL_IDS[file];
  if (!id) {
    console.warn(`跳过 ${file}：没登记在 MODEL_IDS`);
    unknown++;
    continue;
  }
  try {
    const mm = measure(join(modelsDir, file));
    console.log(`${id.padEnd(10)} ${file.padEnd(20)} ${JSON.stringify(mm)}`);
    if (write && calibration.models?.[id]) calibration.models[id].displacementMm = mm;
  } catch (e) {
    console.warn(`跳过 ${file}：${e.message}`);
  }
}

if (write) {
  writeFileSync(calibrationPath, JSON.stringify(calibration, null, 2) + '\n');
  console.log(`已写回 ${calibrationPath}`);
}
if (unknown) console.log(`未登记 ${unknown} 个模型，补 MODEL_IDS 后再跑`);
