# mkvtool 引擎目录（可选）

Windows 本机直跑时，把从 [MkvAutoSubset v5.6.4 Releases](https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4)
下载的 `mkvtool-windows-amd64.exe` 放到本目录即可：

- 可保持原名 `mkvtool-windows-amd64.exe`，或改为 `mkvtool.exe`；
- 也可用环境变量 `PGS_MKVTOOL_BIN` 指向其他位置；
- 本目录下的 `mkvtool*` 与 `*.exe` 已被 `.gitignore` 忽略，不会误提交进仓库。

> `mkvtool` 为 GPL-3.0 第三方二进制，不随本仓库分发；Docker 镜像会在构建时自动下载并校验 SHA256。
