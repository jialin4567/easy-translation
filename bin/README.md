# mkvtool 引擎目录（可选）

Tauri 桌面端（Windows 安装版 `.exe` / 便携版 `.zip`、macOS `.dmg`）可在需要时自行准备 `mkvtool` 引擎：

1. 从 [MkvAutoSubset v5.6.4 Releases](https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4) 下载对应平台的二进制文件：
   - **Windows**：`mkvtool-windows-amd64.exe`，或重命名为 `mkvtool.exe`；
   - **macOS**：`mkvtool-osx-arm64`（Apple Silicon）/ `mkvtool-osx-amd64`（Intel），或重命名为 `mkvtool`；下载后需执行 `chmod +x` 赋予可执行权限，例如 `chmod +x mkvtool-osx-arm64`。
2. 将文件放到桌面程序同级目录，或同级目录下的 `bin/` 目录（也可通过环境变量 `PGS_MKVTOOL_BIN` 指定）。
3. **支持免重启热检测**：放好后直接在应用「ASS 转 PGS」界面点击重新检测即可生效，无需重启应用。

- 本目录下的 `mkvtool*` 与 `*.exe` 已被 `.gitignore` 忽略，不会误提交进仓库。

> `mkvtool` 为 GPL-3.0 第三方二进制，不随本程序分发。
