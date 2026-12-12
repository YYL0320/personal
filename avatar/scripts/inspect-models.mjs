// 读取 GLB/VRM 头部的 JSON chunk，打印版本与 meta 授权信息。
// 用途：给候选模型生成一份可核对的清单，不靠文件名猜授权。
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'models');

for (const file of readdirSync(dir).filter((f) => f.endsWith('.vrm'))) {
  const buf = readFileSync(join(dir, file));
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x46546c67) {
    console.log(`${file}\tNOT_GLB`);
    continue;
  }
  const version = buf.readUInt32LE(4);
  const chunkLen = buf.readUInt32LE(12);
  const chunkType = buf.readUInt32LE(16);
  if (chunkType !== 0x4e4f534a) {
    console.log(`${file}\tNO_JSON_CHUNK`);
    continue;
  }
  const gltf = JSON.parse(buf.subarray(20, 20 + chunkLen).toString('utf8'));
  const ext = gltf.extensionsUsed || [];
  const vrmExt = ext.find((e) => e.startsWith('VRM'));
  let meta = null;
  if (gltf.extensions?.VRMC_vrm) meta = gltf.extensions.VRMC_vrm.meta;
  if (gltf.extensions?.VRM) meta = gltf.extensions.VRM.meta;

  const license = meta?.licenseUrl || meta?.otherLicenseUrl || '';
  const perms = meta?.license?.permission || meta?.licensePermissions || null;
  console.log(
    JSON.stringify(
      {
        file,
        sizeMB: +(buf.length / 1024 / 1024).toFixed(1),
        glb: version,
        vrmExt,
        name: meta?.name ?? null,
        authors: meta?.authors ?? null,
        licenseUrl: license || null,
        permissions: perms,
        commercial: meta?.commercialUssageName ?? meta?.commercialUsage ?? null,
        allowRedistribution: meta?.redistribution ?? null,
        modification: meta?.modification ?? null,
      },
      null,
      0
    )
  );
}
