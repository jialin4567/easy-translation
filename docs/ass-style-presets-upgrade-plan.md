# SRT 转 ASS 样式预设系统升级需求文档

> 创建日期：2026-12-31  
> 状态：已完成全部 4 阶段实施与代码审查，待最终提交/发布确认

---

## 0. 背景与当前基线

当前已完成并归档/收口的前置能力：
- Windows MCP 白名单 `\\?\` 长路径前缀剥离与盘符大小写兼容（已提交 `2d51db1`）；
- Windows `subtitle_export_file` / `subtitle_pgs_save_job_sup` `NtSetInformationFile(FileRenameInformation)` 句柄相对原子提交（消除 `os error 87` 与误导性硬链接报错）；
- `subtitle_ai_create_review_job` 按 ID/名称解析模型方案与重名歧义校验（不再静默回退旧模型）；
- 安装版自定义字体双目录扫描（`<AppData>/fonts` 优先 + `<安装目录>/fonts` 兼容）、真实路径展示与「打开字体目录」按钮；
- 统一中英文标点与标签清理规则引擎（`zhPunctuation` / `enPunctuation` / `cleanup` / `collapseLines`，MCP `subtitle_derive_bilingual` 与翻译页导出后处理共用）；
- 双语 ASS 自动错位 `MarginV`、`primaryMarginV`/`secondaryMarginV`/`secondaryOutline`/`secondaryShadow`、`autoFitLongLine` 超长行自动微缩、中英文 `scaleX`、双语拆分 `Layer 1` / `Layer 0`、高清及以上（`>= 1280x720`）`YCbCr Matrix: TV.709`、字号上限 `220` / 边距上限 `300`、以及基础版 `subtitle_save_style_preset`（单 `custom` 槽位）。

本需求文档覆盖**下一阶段增量升级**，彻底打通多套自定义样式方案、影院参考预设与自定义字体中文名归类。

---

## 一、多套自定义样式预设系统（前端 + 后端 + MCP 同步升级）

### 1. 数据模型与持久化升级
- 将当前单一 `customAssStyle: Option<AssStylePreset>` 槽位升级为**多套自定义样式方案数组**：
  - `customPresets: StylePreset[]`（每套含唯一 `id`、用户自定义 `name`、`isDefault: boolean`、`builtIn: false`、完整排版与中英样式字段含 `scaleX` / `primaryMarginV` / `secondaryMarginV` / `autoFitLongLine` 等）。
  - 保留原有的内置只读预设（`builtIn: true`，不可修改或删除）。
- **旧数据平滑迁移**：
  - 兼容读取旧版 `app-presets-sync.json` 中的 `customAssStyle` 与前端 `localStorage` 旧格式；存在旧 `customAssStyle` 且 `customPresets` 为空时，自动迁移为一条 `id: "custom"`、`name: "自定义"` 的自定义方案。
- **双向实时同步**（修复单向覆盖风险）：
  - 持久化存储于用户配置目录（`<data_dir>/app-presets-sync.json`），带乐观锁 `revision`；
  - 软件启动、SRT 转 ASS 页面保存/删除/设默认，以及 MCP 调用之间保持双向同步（前端 `desktopVaultBridge.ts` 需在启动与页面聚焦/刷新时从后端水合 `customPresets`，避免前端 `localStorage` 静默覆盖 MCP 新保存的方案）。

### 2. 「SRT 转 ASS」页面预设栏 UI
在 `src/modules/ass-converter/AssWorkspace.tsx` 样式预设栏新增完整管理交互：
- **「另存为新方案」**：弹窗输入方案名（如“4K 影院双语”“1080p 影院双语”），从当前编辑参数（或内置预设复制）创建新的自定义方案并自动选中；
- **「保存当前修改」**：覆盖当前选中的自定义方案，并给出明确的“已保存”反馈提示；
- **「重命名 / 删除 / 设为默认」**：
  - 仅自定义方案（`builtIn: false`）允许重命名与删除（带二次确认防误删）；
  - 内置预设不可删除/不可原地覆写，但可点击「另存为新方案」复制出自定义版本；
  - 支持将任意预设（内置或自定义）设为默认启动预设（`isDefault`）。

### 3. MCP 接口同步升级（受 `local_process` 权限控制）
- **`subtitle_list_style_presets`**：返回所有内置预设 + 全部 `customPresets`（带 `id`、`name`、`builtIn`、`isDefault` 与完整样式字段）。
- **`subtitle_save_style_preset`（升级为多方案）**：
  - 支持**新建**（指定新 `id` 或自动生成 slug/uuid + `name`）、**更新**（匹配已有 `builtIn: false` 方案 `id`）、以及 **`isDefault: true`** 设为默认；
  - 严格拒绝覆写内置预设 ID/名称，保持严格字段校验与 `revision` 并发保护。
- **新增 `subtitle_delete_style_preset`（第 25 个 MCP 工具）**：
  - 按 `id` 删除指定自定义方案，仅允许删除 `builtIn: false`；
  - 删除内置预设或不存在的 `id` 时明确报错；若删除的是当前默认方案，自动回退默认标记。
  - 同步更新 `protocol.rs` 工具目录、权限矩阵与测试数量断言。

---

## 二、内置两套影院参考默认预设

在 `shared/builtin-presets.json`（前后端单一事实源）新增两套只读影院参考预设（`builtIn: true`）：

### 1. 「4K 影院双语（鸿蒙）」
- 画布分辨率：`3840 × 2160`（`YCbCr Matrix: TV.709`）
- 边距：`marginL: 120`、`marginR: 120`、`primaryMarginV: 120`（中文 `Layer 1`）、`secondaryMarginV: 42`（英文 `Layer 0`）
- 中文样式（`zh`）：
  - 字体：`HarmonyOS Sans SC`
  - 字号：`156`
  - 横向缩放（`scaleX`）：`88`（88%）
  - 主色：`#DCDCDC`
  - 描边：黑色 `#000000`，宽度 `3.0`
  - 阴影：`1.5`
- 英文样式（`other`）：
  - 字体：`Open Sans SemiCondensed`
  - 字号：`96`
  - 横向缩放（`scaleX`）：`96`（96%）
  - 主色：`#DFC994`
  - 描边：黑色 `#000000`，宽度 `2.6`
  - 阴影：`1.2`

### 2. 「1080p 影院双语（鸿蒙）」
- 画布分辨率：`1920 × 1080`（`YCbCr Matrix: TV.709`）
- 边距：`marginL: 60`、`marginR: 60`、`primaryMarginV: 60`（中文 `Layer 1`）、`secondaryMarginV: 21`（英文 `Layer 0`）
- 中文样式（`zh`）：
  - 字体：`HarmonyOS Sans SC`
  - 字号：`78`
  - 横向缩放（`scaleX`）：`88`（88%）
  - 主色：`#DCDCDC`
  - 描边：黑色 `#000000`，宽度 `1.8`
  - 阴影：`0.8`
- 英文样式（`other`）：
  - 字体：`Open Sans SemiCondensed`
  - 字号：`48`
  - 横向缩放（`scaleX`）：`96`（96%）
  - 主色：`#DFC994`
  - 描边：黑色 `#000000`，宽度 `1.5`
  - 阴影：`0.6`

*(注：需确保 `AssStylePreset` / `shared/builtin-presets.json` 完整支持可选 `primaryMarginV` / `secondaryMarginV`，避免两套影院预设的精确上下边距在转换时被默认公式覆盖。)*

---

## 三、自定义字体中文名读取与 `zh` 分组归类

针对安装版/便携版自定义字体扫描（`src-tauri/crates/subtitle-core/src/fonts.rs`、`pgs/fonts.rs` 及前端字体选择器）：
1. **OpenType 名称读取增强**：
   - 解析自定义字体（`.ttf` / `.otf` / `.ttc`）的 OpenType `name` 表时，优先提取中文本地化名称（如 `nameID = 1` / `16`，Windows Chinese `0x0804` / `0x0404` / `0x0C04` 等语言记录）作为展示名或中文备注；
   - 若字体本身仅含英文 `nameID = 1` 但文件名包含中文（如 `鸿蒙黑体-Medium.ttf`），在展示名称中保留/附带文件名中文备注，方便用户在下拉框一眼识别。
   - **关键不变量**：ASS 导出写入 `Fontname` 时仍须使用 `libass` / DirectWrite / Fontconfig 实际可匹配的合法家族名，不可把仅用于 UI 展示的备注拼进 ASS `Style:` 字体名导致找不到字体。
2. **中文字体分组归类（`zh`）**：
   - 扩展中文字体启发式/Unicode 覆盖率判定（检查 `OS/2` Unicode Range / `cmap` 常用汉字区间，或中文本地化 `name` 记录 / 常见中文字体名如 `HarmonyOS Sans SC`、`Source Han`、`Noto Sans CJK`、`思源`、`鸿蒙`、`方正`、`汉仪`、`霞鹜` 等），将中文字体正确归类到中文（`zh`）分组而非误分到外语组。

---

## 四、实施拆分建议（下一轮压缩上下文后执行）

1. **Step 1（Rust 存储与预设核心）**：升级 `vault.rs`（`AppPresetsStore` 多套 `customPresets` + 旧 `customAssStyle` 自动迁移 + 默认预设标记）、`presets.rs`（可选 `primaryMarginV`/`secondaryMarginV` + 校验函数）、`shared/builtin-presets.json`（新增 2 套鸿蒙影院预设）。
2. **Step 2（Rust MCP 接口）**：升级 `subtitle_list_style_presets`、`subtitle_save_style_preset`（多方案新建/更新/设默认）与新增 `subtitle_delete_style_preset`（第 25 工具），补全单测。
3. **Step 3（Tauri IPC + 前端桥接与预设管理 UI）**：新增/升级预设读写 IPC、`desktopVaultBridge.ts` 双向水合、以及 `AssWorkspace.tsx` 另存为/保存/重命名/删除/设默认交互与测试。
4. **Step 4（自定义字体 OpenType 中文名与 `zh` 分组）**：改造 `fonts.rs` / `pgs/fonts.rs` 名称解析与分组逻辑并同步前端字体选择器展示，补全单测与全仓门禁。
