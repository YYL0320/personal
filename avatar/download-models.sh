#!/usr/bin/env bash
# 拉回 8 个候选 VRM。模型 148MB，不进版本库，clone 之后跑这个。
set -euo pipefail
cd "$(dirname "$0")/models"

fetch() { # fetch <out> <url>
  [ -f "$1" ] && { echo "跳过 $1"; return; }
  echo "下载 $1"
  curl -fL --retry 2 -o "$1" "$2"
}

# VRoid 官方样例（A/B）与つくよみちゃん：仓库镜像
VX="https://raw.githubusercontent.com/SanHsien/voxavatar/main/public/assets/models"
fetch AvatarSample_A.vrm "$VX/AvatarSample_A.vrm"
fetch AvatarSample_B.vrm "$VX/AvatarSample_B.vrm"
fetch Tsukuyomi.vrm     "$VX/Tsukuyomi-chan_Type-A.vrm"

# VRM 初期样例（CC0）
MS="https://raw.githubusercontent.com/madjin/vrm-samples/master/vroid/beta"
fetch Shino.vrm         "$MS/Sendagaya_Shino.vrm"
fetch DarknessShibu.vrm "$MS/Darkness_Shibu.vrm"

# VRoid 0.14.0 CC0 包（Vivi / Victoria / 女性素体）：zip 里只有一个 vrm
OGA="https://opengameart.org/sites/default/files"
tmp=$(mktemp -d)
unzip_one() { # unzip_one <zip 名> <包内 vrm 名> <目标名>
  [ -f "$3" ] && { echo "跳过 $3"; return; }
  echo "下载并解压 $3"
  curl -fL --retry 2 -o "$tmp/$1.zip" "$OGA/$1.zip"
  unzip -o -q "$tmp/$1.zip" -d "$tmp/$1"
  cp "$tmp/$1/$2" "$3"
}
unzip_one avatarsample_e AvatarSample_E.vrm Vivi.vrm
unzip_one avatarsample_g AvatarSample_G.vrm Victoria.vrm
unzip_one base_female  Base_Female.vrm    BaseFemale.vrm
rm -rf "$tmp"

ls -lh
echo "完成。启动：node ../scripts/serve.mjs"
