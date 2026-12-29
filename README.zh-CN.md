<p align="center"><img src="assets/brand/app-icon-macos.svg" alt="Bosun 标志" width="80" height="80"></p>

# Bosun

[English](README.md) | **简体中文**

Bosun 是一款连接自己机器上编码 Agent 的原生客户端。在 Mac 或 Linux 机器上运行 Claude Code、Codex 或 DSH，用 macOS、Linux、iOS 或 Android 设备继续同一段对话并审批操作。

**从[安装指南](docs/packaging.md)或 [Linux 服务器指南](docs/linux-client.md#headless-servers)开始。** 在常用设备上安装客户端，在每台运行 Agent 的机器上安装守护进程。

**你的机器，你的订阅，你的密钥。** Bosun 里的每个 Agent 都运行在你自己的机器上，使用你在那台机器上安装的编码工具，并以你自己的订阅或 API 密钥登录。登录状态和密钥只留在那台机器上，由该工具保存，或放在由你控制的文件里。Bosun 不代理也不转售模型访问，从不让你的请求经过它的服务器，也从不保存你的服务商凭据。在那台机器上以你的用户身份运行的程序（包括 Agent 运行的工具）可以读取编码工具保存的内容，这和你自己使用该工具时一样。

## 架构

| 组件 | 职责 |
| --- | --- |
| [原生客户端](apps/client/README.md) | 在桌面和移动设备上聊天、审批、查看文件与历史 |
| [`bosund`](apps/bosund) 和 `bosun` CLI | 运行本机 Agent、管理项目和配对机器 |
| [API 服务（`bosun-api`）](apps/api/README.md) | 处理登录与设备注册、保存加密的历史记录与附件，并可选内置推送通知 |
| [实时中继（`bosun-relay`）](deploy/relay/README.md) | 通过 WebSocket 在已注册设备之间转发密文 |

## 功能

- **跨机器工作。** 在已配对的机器上选择项目和 Agent。在任意已注册客户端继续对话，Agent 仍在选定的机器上运行。
- **在自己的设备上审批。** 审批由客户端设备签名。委派任务同时受调用方权限和目标机器设置限制。
- **加密同步对话和文件。** 消息、工具输出、附件和审批内容在你的设备上加密，服务器上没有可读的内容，也没有密钥。能登录你账号的人或控制服务器的人可以加入新设备，有新设备加入时你会收到提醒。[威胁模型](docs/threat-model.md)说明服务和设备各自能看到的信息。
- **自托管。** 只需部署两个后端服务：[API 服务（`bosun-api`）](apps/api/README.md)（包含可选的进程内 APNs、FCM 与 Web Push 推送）和[实时中继（`bosun-relay`）](deploy/relay/README.md)。

## 安装

1. 为常用设备安装客户端。Apple Silicon Mac 可通过 Homebrew 安装（`brew install --cask bosun-hq/tap/bosun-desktop`），已发布的安装包见 [GitHub Releases](https://github.com/bosun-hq/bosun/releases)，从源码构建见[打包指南](docs/packaging.md)。
2. 在运行 Agent 的机器上安装支持的运行时并登录，然后通过 Homebrew（`brew install bosun-hq/tap/bosun`，见 [bosun-hq/homebrew-tap](https://github.com/bosun-hq/homebrew-tap)）或带 SHA-256 校验的 `curl` 脚本（`https://github.com/bosun-hq/bosun/releases/latest/download/install.sh`）安装 Bosun CLI 与守护进程（支持 Apple Silicon Mac 与 x86-64 Linux，也可参阅[守护进程构建说明](docs/packaging.md#daemon-artifact)）。
3. 登录客户端，打开**连接机器**并在目标机器运行生成的一次性命令（或手动执行 `bosun join` 与 `bosun service install --bin "$(brew --prefix bosun)/bin/bosun"`）。在机器上运行 `bosun status` 可以查看守护进程和检测到的运行时。

无桌面环境的 Linux 服务器可以通过 SSH 按[服务器配对指南](docs/linux-client.md#headless-servers)操作。

## 本地开发

安装 Bun 1.4.3，在仓库根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
```

原生客户端使用 NSH 0.6.1。在 macOS 安装平台依赖后，可以从仓库根目录运行 `nsh run apps/client`。其他平台的依赖和原生测试命令见[客户端开发指南](apps/client/README.md)。[NSH 源码与许可证](https://github.com/longbridge/nsh/blob/v0.6.1/README.md#license)。

## 发布

[GitHub Actions CI](.github/workflows/ci.yml) 在 GitHub 托管 runner 上运行检查。推送 `vMAJOR.MINOR.PATCH` tag 并通过校验后，[发布工作流](.github/workflows/release.yml)会构建 macOS ZIP、Linux DEB 和 tarball、签名后的 iOS IPA，以及 macOS 和 Linux 守护进程归档。

iOS job 会把签名的 IPA 上传到 TestFlight。Android 使用[托管的网页应用](docs/packaging.md#android)，在手机的 Chrome 里安装。打 tag 前需要在发布环境配置 `BOSUN_PRODUCTION_RELAY_URL`（Linux）和 `BOSUN_PRODUCTION_API_ORIGIN`（macOS、iOS）。具体配置和产物见[发布指南](docs/packaging.md#tag-release-candidates)。

[服务端镜像工作流](.github/workflows/relay-image.yml)发布 Linux amd64 和 arm64 镜像 `ghcr.io/bosun-hq/bosun-relay` 与 `ghcr.io/bosun-hq/bosun-api`。在 `bosun-hq/bosun` 推送 `relay-vMAJOR.MINOR.PATCH` tag，或从该仓库的 `main` 手动运行工作流。首次发布涉及包可见性设置，见 [GHCR 发布说明](deploy/relay/README.md#publish-the-images)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [打包与安装](docs/packaging.md) | 构建、签名、安装和升级 Bosun |
| [原生客户端](apps/client/README.md)和 [Linux 指南](docs/linux-client.md) | 客户端开发、原生测试和 Linux 配对 |
| [API 服务（`bosun-api`）](apps/api/README.md)和[中继服务（`bosun-relay`）](deploy/relay/README.md) | 自托管服务的部署与运维 |
| [协议](docs/protocol.md)和[威胁模型](docs/threat-model.md) | 加密、设备信任和服务可见的数据 |
| [贡献指南](CONTRIBUTING.md) | 报告问题和提交改动 |

## 许可证

Bosun 采用 [GNU Affero 通用公共许可证第 3 版](LICENSE)（仅第 3 版，`AGPL-3.0-only`）。第三方组件保留各自的许可证条款。参见[客户端第三方声明](apps/client/assets/licenses/)、[BIP-39 词表声明](packages/identity/src/bip39-english.LICENSE)和 [Agent Client Protocol schema 许可证](apps/bosund/src/adapters/acp/acp-schema/schema-v1.34.1/LICENSE)。
