<p align="center"><img src="assets/brand/app-icon-macos.svg" alt="Bosun logo" width="80" height="80"></p>

# Bosun

**English** | [简体中文](README.zh-CN.md)

Bosun is a native client for coding agents on your own machines. Run Claude Code, Codex, or DSH on a Mac or Linux machine, then continue the same conversation and approve actions from a macOS, Linux, iOS, or Android device.

**Start with the [installation guide](docs/packaging.md) or the [Linux server guide](docs/linux-client.md#headless-servers).** Install the client on the device you use and the daemon on each machine that runs an agent.

**Your machines, your subscriptions, your keys.** Every agent in Bosun runs on a machine you own, through the coding tool you installed there, signed in with your own subscription or API key. Sign-ins and keys stay with that tool, or in a file you control, on that machine. Bosun does not proxy or resell model access, never routes your requests through its servers, and never stores your provider credentials. Programs running as your user on that machine, including the tools your agents run, can read what the coding tool keeps, just as when you use it yourself.

## Architecture

| Component | Role |
| --- | --- |
| [Native client](apps/client/README.md) | Chats, approvals, files, and history on desktop and mobile |
| [`bosund`](apps/bosund) and the `bosun` CLI | Run local agents, manage projects, and enroll the machine |
| [API service (`bosun-api`)](apps/api/README.md) | Sign-in, device enrollment, encrypted history and attachment storage, and optional in-process push notifications |
| [Live relay (`bosun-relay`)](deploy/relay/README.md) | Route encrypted traffic between enrolled devices over WebSockets |

## Capabilities

- **Work across machines.** Choose a project and agent runtime on a paired machine. Follow the thread from any enrolled client while the runtime stays on that machine.
- **Review actions from your device.** A client-device signature authorizes approvals. Delegated work is limited by both the caller's permissions and the target machine's settings.
- **Sync encrypted conversations and files.** Messages, tool output, attachments, and approvals are encrypted on your devices, and the services store no readable content and no keys. Whoever controls your account sign-in or the server can add a device, and you get a notice when one is added. The [threat model](docs/threat-model.md) documents what services and endpoints can observe.
- **Self-host the services.** Deploy exactly two backend services: the [API service (`bosun-api`)](apps/api/README.md) (including optional in-process APNs, FCM, and Web Push notifications) and the [live relay (`bosun-relay`)](deploy/relay/README.md).

## Installation

1. Install a client build for your device. On Apple Silicon macOS you can install via Homebrew (`brew install --cask bosun-hq/tap/bosun-desktop`), or see [GitHub Releases](https://github.com/bosun-hq/bosun/releases) for published builds and the [packaging guide](docs/packaging.md) to build from source.
2. Install and sign in to a supported runtime on the machine where the agent will run. Install the [Bosun daemon and CLI](https://github.com/bosun-hq/homebrew-tap) on that machine via Homebrew (`brew install bosun-hq/tap/bosun`) or the verified `curl` installer (`https://github.com/bosun-hq/bosun/releases/latest/download/install.sh`) on Apple Silicon macOS or x86-64 Linux (or see [Daemon artifact](docs/packaging.md#daemon-artifact)).
3. Sign in to the client, open **Connect a machine**, and run the generated one-time command on the agent machine (or run `bosun join` and `bosun service install --bin "$(brew --prefix bosun)/bin/bosun"`). Run `bosun status` on the machine to see the daemon and detected runtimes.

For a headless Linux machine, follow the [server enrollment steps](docs/linux-client.md#headless-servers) over SSH.

## Local development

Install Bun 1.4.3 and run the checks from the repository root.

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
```

The native app uses NSH 0.6.1. With the platform dependencies installed, run `nsh run apps/client` from the repository root on macOS. The [native client guide](apps/client/README.md) covers other targets and native tests. [NSH source and license](https://github.com/longbridge/nsh/blob/v0.6.1/README.md#license).

## Releases

[GitHub Actions CI](.github/workflows/ci.yml) runs checks on GitHub-hosted runners. The [release workflow](.github/workflows/release.yml) builds bundles only after a `vMAJOR.MINOR.PATCH` tag push passes validation. It produces a macOS ZIP, Linux DEB and tarball, signed iOS IPA, and daemon archives for macOS and Linux.

The iOS job uploads the signed IPA to TestFlight. Android uses the [hosted web app](docs/packaging.md#android), which Chrome installs on the phone. Set `BOSUN_PRODUCTION_RELAY_URL` for Linux and `BOSUN_PRODUCTION_API_ORIGIN` for macOS and iOS in the release environments before tagging. See [release configuration and artifacts](docs/packaging.md#tag-release-candidates).

The [server image workflow](.github/workflows/relay-image.yml) publishes `ghcr.io/bosun-hq/bosun-relay` and `ghcr.io/bosun-hq/bosun-api` for Linux amd64 and arm64. Every release tag (`vMAJOR.MINOR.PATCH`) and test tag (`rc/MAJOR.MINOR.PATCH-rc.N`) publishes them with the same version as the apps. Nothing is deployed. See the [GHCR release instructions](deploy/relay/README.md#publish-the-images) for first-time package visibility.

## Documentation

| Guide | Use it to |
| --- | --- |
| [Packaging and installation](docs/packaging.md) | Build, sign, install, and upgrade Bosun |
| [Native client](apps/client/README.md) and [Linux](docs/linux-client.md) | Develop the client, run native tests, and pair Linux hosts |
| [API service (`bosun-api`)](apps/api/README.md) and [relay (`bosun-relay`)](deploy/relay/README.md) | Deploy and operate your own services |
| [Protocol](docs/protocol.md) and [threat model](docs/threat-model.md) | Understand encryption, device trust, and service visibility |
| [Contributing](CONTRIBUTING.md) | Report issues and submit changes |

## License

Bosun is licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`). Third-party components retain their own terms. See the [client notices](apps/client/assets/licenses/), the [TinyASR notice](apps/web/public/licenses/tinyasr-GPL.txt), the [BIP-39 word list notice](packages/identity/src/bip39-english.LICENSE), and the [Agent Client Protocol schema license](apps/bosund/src/adapters/acp/acp-schema/schema-v1.34.1/LICENSE).
