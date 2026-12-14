#!/usr/bin/env bash
# 重新生成自托管 Noto Serif SC 700 子集。
#
# 前置条件（仅开发机一次性执行，Docker 构建不联网）：
#   python3 -m pip install --user fonttools brotli
#   下载 Noto CJK 的 NotoSerifSC-Bold.otf，或 google/fonts 的可变字体：
#     https://raw.githubusercontent.com/google/fonts/main/ofl/notoserifsc/NotoSerifSC%5Bwght%5D.ttf
#   若使用可变字体，先固定字重：
#     python3 -m fontTools.varLib.instancer NotoSerifSC-VF.ttf wght=700 -o NotoSerifSC-Bold.ttf
#
# 用法：
#   NOTO_SERIF_SRC=/path/to/NotoSerifSC-Bold.ttf bash scripts/fonts/build-font.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="${NOTO_SERIF_SRC:-}"
OUT="$ROOT/src/app/fonts/NotoSerifSC-700-subset.woff2"
CHARS="$ROOT/scripts/fonts/serif-chars.txt"
PYFTSUBSET="${PYFTSUBSET:-pyftsubset}"

if [[ -z "$SRC" || ! -f "$SRC" ]]; then
  echo "缺少字体源文件：请设置 NOTO_SERIF_SRC=/path/to/NotoSerifSC-Bold.ttf" >&2
  exit 1
fi

"$PYFTSUBSET" "$SRC" \
  --text-file="$CHARS" \
  --unicodes="U+0020-007E,U+00B7,U+2014,U+2018-201D,U+2026,U+3000-303F,U+FF01-FF5E" \
  --layout-features='kern,palt,vert' --no-hinting --desubroutinize --flavor=woff2 \
  --output-file="$OUT"

ls -lh "$OUT"
