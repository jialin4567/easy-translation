# Third-Party Notices

本项目（Subtitle Pipeline）自身源码采用 **MIT License**，完整文本见根目录 [`LICENSE`](./LICENSE)。

本文件汇总随仓库或 Docker 镜像分发的第三方组件、字体及其许可证。各许可证完整文本位于 [`licenses/`](./licenses/) 目录。

---

## 1. 第三方工具

### mkvtool（MkvAutoSubset）

| 项目 | 说明 |
| :--- | :--- |
| 组件 | `mkvtool` |
| 上游项目 | [MkvAutoSubset/MkvAutoSubset](https://github.com/MkvAutoSubset/MkvAutoSubset) |
| 使用版本 | `v5.6.4` |
| 许可证 | **GNU General Public License v3.0（GPL-3.0）** |
| 许可证全文 | [`licenses/GPL-3.0.txt`](./licenses/GPL-3.0.txt) |
| 发布页 | <https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4> |
| 对应源码 | <https://github.com/MkvAutoSubset/MkvAutoSubset/tree/v5.6.4> |

Docker 镜像在构建阶段从上述 GitHub Releases 下载 `mkvtool-linux-amd64` 或 `mkvtool-linux-arm64` 静态二进制，并安装到最终镜像的 `/usr/local/bin/mkvtool`，用于 ASS → PGS 渲染。

> 注意：本项目源码仍按 MIT 分发；`mkvtool` 二进制作为独立程序按其 GPL-3.0 条款分发。若重新分发本项目的 Docker 镜像，请同时保留本声明、GPL-3.0 全文，并提供上述对应源码的获取方式。

---

## 2. 内置字体

以下字体位于 [`fonts-builtin/`](./fonts-builtin/)，构建时复制到镜像的 `/app/fonts/builtin/`：

| 文件 | 字体名称 | 版权方 / 来源 | 许可证 | 许可证文本 |
| :--- | :--- | :--- | :--- | :--- |
| `NotoSansSC-Medium.ttf` | Noto Sans SC | Google / Adobe | SIL Open Font License 1.1 | [`licenses/OFL-1.1.txt`](./licenses/OFL-1.1.txt) |
| `NotoSansJP-Medium.ttf` | Noto Sans JP | Google / Adobe | SIL Open Font License 1.1 | [`licenses/OFL-1.1.txt`](./licenses/OFL-1.1.txt) |
| `Pretendard-Medium.otf` | Pretendard | Kil Hyung-jin；CJK 部分源自 Adobe / Google 的 Source Han Sans | SIL Open Font License 1.1 | [`licenses/OFL-1.1.txt`](./licenses/OFL-1.1.txt) |
| `Roboto-Medium.ttf` | Roboto | Google | Apache License 2.0 | [`licenses/APACHE-2.0.txt`](./licenses/APACHE-2.0.txt) |
| `RobotoCondensed-Regular.ttf` | Roboto Condensed | Google | Apache License 2.0 | [`licenses/APACHE-2.0.txt`](./licenses/APACHE-2.0.txt) |

另有一款用于界面标题的自托管子集字体：

| 文件 | 字体名称 | 版权方 / 来源 | 许可证 | 许可证文本 |
| :--- | :--- | :--- | :--- | :--- |
| `src/app/fonts/NotoSerifSC-700-subset.woff2` | Noto Serif SC（700 字重子集） | Google | SIL Open Font License 1.1 | [`src/app/fonts/OFL.txt`](./src/app/fonts/OFL.txt) / [`licenses/OFL-1.1.txt`](./licenses/OFL-1.1.txt) |

字体来源、子集生成方式与更新流程见 [`src/app/fonts/README.md`](./src/app/fonts/README.md)，内置字体明细见 [`fonts-builtin/LICENSES.md`](./fonts-builtin/LICENSES.md)。

---

## 3. 用户自定义字体

`./fonts/` 目录仅用于用户自行挂载自定义字体，**不随仓库或镜像分发**。用户应确保其放入该目录的字体具有合法使用与再分发授权。请勿提交微软雅黑、微软黑体等闭源商业字体。
