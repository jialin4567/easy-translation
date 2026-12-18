# 自定义字幕字体目录

把需要用于预览和 ASS 导出的字体文件（`.ttf` / `.otf` / `.woff2` / `.woff`）直接放进自定义字体目录即可，无需修改安装包或重新构建。

## 各平台放置位置

- **Windows 便携版**：直接放到便携包解压目录的 `fonts/`（即本文件所在目录）。
- **Windows 安装版 / macOS 安装版**：在应用「SRT 转 ASS」界面点击打开自定义字体目录（位于系统应用数据目录下的 `fonts/`），或通过环境变量 `CUSTOM_FONTS_DIR` 指定其他位置。
- 在「SRT 转 ASS」页面的字体选择器点击「刷新字体」，新字体即出现在「自定义字体」分组，立即生效。

## 字体要求

- 支持 `.ttf` / `.otf` / `.woff2` / `.woff`；单个文件上限 50MB；隐藏文件、符号链接与非普通文件会被忽略。
- 字体文件需能被当前用户读取。
- 建议使用 OFL / Apache-2.0 / MIT 等可自由再分发的字体，不要放入微软雅黑等闭源商业字体。
- ASS 导出会写入字体真实的家族名（Family Name）；若文件元数据缺失，则回退为去除扩展名后的文件名。
- 可在本目录放置可选的 `manifest.json` 为字体补充展示名与语言分组：

  ```json
  {
    "MySubtitleFont.ttf": {
      "label": "我的字幕字体",
      "langGroup": "zh"
    }
  }
  ```

桌面版已内置 5 款常用开源字体（Noto Sans SC、Noto Sans JP、Pretendard、Roboto、Roboto Condensed），本目录仅用于额外补充。桌面版安装包/便携包与仓库均已内置上述 5 款开源字体，详见项目根目录 `THIRD_PARTY_NOTICES.md` 与 `fonts-builtin/LICENSES.md`。
