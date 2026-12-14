# Noto Serif SC 自托管子集

本目录只收录顶栏品牌、页面 `h1`、aside `h2` 等标题位置使用的中文衬线字体子集，正文与弹窗仍使用系统无衬线字体。

## 产物

| 文件 | 说明 |
| --- | --- |
| `NotoSerifSC-700-subset.woff2` | 仅 700 字重；含 `serif-chars.txt` 中标题汉字、ASCII、中英标点。目标 ≤ 100KB，硬上限 150KB。 |
| `OFL.txt` | Noto Serif SC 的 SIL Open Font License 1.1 原文。 |
| `../../scripts/fonts/serif-chars.txt` | 参与子集的字符表（每行一个字）。 |
| `../../scripts/fonts/build-font.sh` | 可复现的生成脚本。 |

## 来源与版本

- 上游：Google Noto CJK / google/fonts `ofl/notoserifsc`。
- 本产物由 `NotoSerifSC[wght].ttf` 可变字体固定 `wght=700` 后，用 `pyftsubset` 裁切生成。
- 许可证：SIL OFL 1.1，见 `OFL.txt`。

## 生成命令

```bash
python3 -m pip install --user fonttools brotli

# 下载可变字体并固定 700 字重
curl -L -o /tmp/NotoSerifSC-VF.ttf \
  "https://raw.githubusercontent.com/google/fonts/main/ofl/notoserifsc/NotoSerifSC%5Bwght%5D.ttf"
python3 -m fontTools.varLib.instancer /tmp/NotoSerifSC-VF.ttf wght=700 -o /tmp/NotoSerifSC-Bold.ttf

# 生成子集（产物入库；Docker 构建不联网）
NOTO_SERIF_SRC=/tmp/NotoSerifSC-Bold.ttf bash scripts/fonts/build-font.sh
```

## 字符表更新流程

1. 新增或修改 `font-serif` 标题后，把其中新增汉字追加到 `scripts/fonts/serif-chars.txt`（去重即可）。
2. 重新执行上面的生成命令。
3. 检查产物体积：`ls -lh src/app/fonts/NotoSerifSC-700-subset.woff2`，应 ≤ 150KB。
4. 执行 `npm run build`，确认 `.next` 产物中字体来自 `/_next/static/media/`，且没有任何 Google Fonts 外链。

未覆盖的生僻字会自动回退到系统衬线字体，属于装饰性降级，不影响正文可读性。
