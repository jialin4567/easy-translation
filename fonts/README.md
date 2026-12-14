# 自定义字幕字体目录

把需要用于预览和 ASS 导出的字体文件（`.ttf` / `.otf` / `.woff2` / `.woff`）直接放进本目录即可。

- 容器启动时以只读方式挂载到 `/app/fonts/custom`，**无需重新打镜像**。
- **Windows 本机直跑**（`start-windows.bat`）时，本目录会作为自定义字体目录直接读取；字体文件需能被当前用户读取，建议放在本目录或通过 `CUSTOM_FONTS_DIR` 指向其他位置。
- 在「SRT 转 ASS」页面的字体选择器点击「刷新字体」，新字体即出现在「自定义字体」分组。
- 单个文件上限 50MB；隐藏文件、符号链接与非普通文件会被忽略。
- 宿主机文件必须对容器内 uid `1001`（`nextjs` 用户）可读，例如：

  ```bash
  chmod 644 fonts/*.ttf
  # 或按需调整目录权限，使 uid 1001 可进入并读取
  ```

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

镜像已内置 5 款常用开源字体（Noto Sans SC、Noto Sans JP、Pretendard、Roboto、Roboto Condensed），本目录仅用于额外补充。内置字体的版权与许可证见根目录 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 与 [`fonts-builtin/LICENSES.md`](../fonts-builtin/LICENSES.md)。
