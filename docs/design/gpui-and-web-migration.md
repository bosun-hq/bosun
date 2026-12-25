# Bosun Client Migration: GPUI Desktop + Mobile Web PWA

> **Status:** Active implementation
> **Architecture:** Zero-knowledge relay preserved; machines run `bosund` locally. NSH client replaced by:
> 1. **Shared Web UI (`apps/web`)**: One responsive React 19 + Vite + TypeScript UI reused on **both** Mobile Web PWA and Desktop (`bosun-desktop`) — covering Composer, simplified `Auto` permission selector, inline-editable Plan review card with decision forks, parent-grouped Cross-Machine Task Orchestration, and Timeline.
> 2. **Desktop (`apps/desktop`)**: Native Rust desktop host (`bosun-desktop`) for macOS & Linux. On macOS it renders the single `apps/web/dist` UI inside a full-window native `WKWebView` backed by a **local-only, token-authenticated loopback host (`127.0.0.1:0`)** with window-chrome bridge controls and no secondary desktop UI or GPUI fallback toggle. Artifact previews launch the separate loopback `artifact-host` and open in the **OS system browser**.
> 3. **Mobile / Web (`apps/web`)**: Directly deployed responsive PWA reusing Bosun's E2EE TypeScript core (`packages/client-core`, `@bosun/crypto`, `@bosun/identity`, `@bosun/protocol`), with IndexedDB encrypted key wrapping & projection store, plus RFC 8291/8292 Web Push (VAPID) notifications. Android installs this PWA from Chrome. The iOS app (`apps/ios`) carries the same build inside a native shell that keeps the keys in the Keychain, holds the network connection and registers for APNs.

---

## 1. Core Architectural Invariants

1. **User-Owned Runtimes & Zero-Knowledge Relay**: Users continue running `bosund` (Claude Code, Codex, Antigravity) on their own Mac/Linux machines. `apps/api` (`bosun-api`) and `apps/relay` (`bosun-relay`) remain zero-knowledge encrypted routers.
2. **Protocol & Vector Parity**:
   - TypeScript (`packages/{crypto,identity,protocol,client-core}`) and Rust (`apps/desktop/crates/{bosun-crypto,bosun-protocol,bosun-client-core}`) MUST pass the exact same golden vectors (`packages/crypto/vectors.json`, `packages/identity/vectors.json`) and interoperate live over `apps/api` + `apps/relay` + `bosund`.
3. **Zero Regression on Existing Code**:
   - `apps/client` (legacy NSH), `crates/bosund`, `apps/api` (including internal `apps/api/src/push`), and `apps/relay` remain working and green during migration.
   - `apps/desktop/Cargo.toml` is a standalone Cargo workspace isolated from `crates/bosund/Cargo.toml` and `apps/client/ext/Cargo.toml`.
4. **Design System Fidelity**:
   - Both `apps/web` and `apps/desktop` strictly consume the semantic tokens in `apps/client/theme.json` and rules in `skills/design-system/SKILL.md`, `bosun-uxui/`, and `bosun-motion-ui/`:
     - Warm neutral palette (Light `#fbfaf9` / Dark `#1d1d1c`), 1px hairline borders, `tabular-nums`, zero gradients/glow/emojis.
     - Unified animated capsule tabs & segmented controls (`SegmentedControl`, `border-radius: 999px` recessed `fill-weak` rail with `3px` padding + `1px` border, `xs`/`sm`/`md` `min-height` `28/32/36px` -> `30/34/36px` actual outer height, fixed `36px` touch rail with centered `44px` hit targets, and ONE raised `surface-strong` pill gliding via `transform` + `width` over `205ms cubic-bezier(0.22, 1, 0.36, 1)` on active change with instant first-paint/resize/reduced-motion positioning).
     - Runtime visibility invariant: only runtimes that are `installed && enabled && logged_in && healthy` appear in composer/model pickers and status bar.
     - Paste rule: text `> 400 KB` converts into a `.txt` attachment automatically.
     - Mobile touch targets `>= 44px`, `env(safe-area-inset-bottom)` respected, read-only enabled runtimes in `MachineScreen`.
5. **Desktop Artifact Preview**:
   - Decrypted artifact bytes (`html` single file or `site` `.tar`) are served by the in-process loopback `artifact_host` (with strict `SANDBOX_CSP`, `SHELL_CSP`, path-token auth, `nosniff`, `no-store`) and opened via the OS system browser (`open` on macOS, `xdg-open` on Linux).

---

## 2. Target Workspace Layout

```text
packages/
  crypto/                   # Shared TS crypto (@noble/*, browser-ready)
  identity/                 # Shared TS identity, device list, grants, push types (incl. web push)
  protocol/                 # Shared TS wire protocol
  client-core/              # Pure TS, NSH-free client core (LiveSession, ClientIdentity,
                            #   RecordProjection, RelayConnection, CommandClient, view models,
                            #   browser IndexedDB LocalStore & WebDeviceKeys adapters, DemoSource)

apps/
  api/                      # bosun-api service (+ BOSUN_WEB_ORIGINS CORS, in-process APNs/FCM/Web Push)
  relay/                    # bosun-relay live WebSocket relay service
  web/                      # Mobile-first responsive PWA (React 19 + Vite + TS + Service Worker)
  desktop/                  # Rust GPUI Desktop Cargo workspace
    Cargo.toml
    crates/
      bosun-crypto/         # Wire-compatible E2E crypto (verified against packages/crypto/vectors.json)
      bosun-protocol/       # Wire types, device list, grants, commands, records, frames, CPace pairing
      bosun-client-core/    # Pure Rust client engine (reusing ext/* logic without nsh-core +
                            #   RelayClient + RecordProjection + CommandSigner + ArtifactHost browser open)
      bosun-desktop/        # Native GPUI + gpui-component desktop app (macOS & Linux)
  client/                   # Legacy NSH client (retained until cutover; the stable macOS release already uses desktop/)

crates/
  bosund/                   # Native Rust daemon (unchanged standalone Cargo workspace)
```

---

## 3. Parallel Execution Tracks & Ownership

| Track | Scope | Owned Paths | Verification |
|---|---|---|---|
| **Track 0 (Server)** | Web CORS allowlist (`BOSUN_WEB_ORIGINS`), `push_register_web`, RFC 8291/8292 VAPID Web Push in `apps/api/src/push`, threat-model web boundary note | `packages/identity/src/push.ts`, `apps/api/src/*`, `docs/threat-model.md` | `bun test packages/identity apps/api` (incl. RFC 8291 Appendix A vector) |
| **Track 1 (Mobile Web)** | `packages/client-core` (browser-safe extraction + IndexedDB store + WebCrypto key store + WebPush client) + `apps/web` PWA | `packages/client-core/**`, `apps/web/**` | `bun test packages/client-core`, `vitest`, `vite build`, live loopback relay E2E, Ego Lite visual QA (390×844 & desktop, light & dark) |
| **Track 2 (Rust Core)** | `apps/desktop` Cargo workspace + `bosun-crypto` + `bosun-protocol` + `bosun-client-core` (stripped `ext/*` + SQLCipher + Relay + Projection + ArtifactHost system browser opener + Demo/Live sessions) | `apps/desktop/Cargo.toml`, `apps/desktop/crates/bosun-crypto/**`, `apps/desktop/crates/bosun-protocol/**`, `apps/desktop/crates/bosun-client-core/**` | `cargo test --manifest-path apps/desktop/Cargo.toml` (incl. JSON vector parity & live loopback relay test) |
| **Track 3 (GPUI Desktop)** | `apps/desktop/crates/bosun-desktop` full native GPUI app + packaging script `scripts/package-desktop-gpui.ts` | `apps/desktop/crates/bosun-desktop/**`, `scripts/package-desktop-gpui.ts` | `cargo test -p bosun-desktop`, `cargo build --release -p bosun-desktop`, real macOS window launch & screenshot QA |

---

## 4. Security & Web Trust Boundary Notes

- Native desktop (`bosun-desktop`) preserves the pinned-binary threat model: keys stay in OS Keychain / Secret Service and SQLCipher encrypts cached history locally.
- **Desktop Shared Web UI Isolation & Packaging Boundaries**:
  - `bosun-desktop` bundles `apps/web/dist` into `Bosun.app/Contents/Resources/web-dist` (macOS) and `bosun-desktop-linux-<arch>/web-dist` (Linux) via `scripts/package-desktop-gpui.ts` (dev builds resolve workspace `apps/web/dist` or `BOSUN_WEB_DIST_DIR`).
  - `DesktopWebHost` (`apps/desktop/crates/bosun-desktop/src/web_host.rs`) binds strictly to `127.0.0.1:0`, enforces exact `Host: 127.0.0.1:<port>` and same-origin `Origin`, emits zero permissive CORS headers, sets `frame-ancestors 'none'` + `X-Frame-Options: DENY` + per-response CSP script nonces, validates path traversal via canonical root prefix checks, and gates every `/api/desktop/*` call (including SSE `/api/desktop/events`) behind a per-launch 256-bit constant-time `X-Bosun-Desktop-Token`.
  - `window.__BOSUN_DESKTOP_BRIDGE__` is injected ONLY into loopback `index.html`; standalone Mobile Web PWA deployments never expose or receive local desktop capabilities.
  - Artifact previews on desktop dispatch `OpenArtifact { openBrowser: true }` to `ClientEngine`'s separate loopback `ArtifactHost` and open in the **OS system browser** — never running untrusted artifact scripts in the main app WebView.
- **Auto Default & 3-Layer Subtask Authorization**:
  - New threads default to `auto_edit` (`Auto`) without mapping `AutoEdit` to `FullAccess`.
  - Routine in-scope subtasks (same local workspace project OR verified same-account trusted remote peer within `task_approval_cap`) dispatch with **0 extra approval cards** across Caller (`task_mcp.rs`), Receiver (`orchestration.rs`), and Runtime (`claude.rs`, `codex.rs`), while unrelated local registered projects (`cross_workspace_project`), untrusted remote targets (`untrusted_remote_target`), explicit `ask`/`reject` policies, `agy_native_default` signed profile consent, `ReadOnly`, expired turns, and previously `Declined` retries remain strictly enforced.
- Mobile Web (`apps/web`) adds the **web asset origin (host/CDN)** to the endpoint trust boundary: a compromised web host could serve modified JS on reload. Device keys in the browser are stored in IndexedDB wrapped by a non-extractable WebCrypto AES-GCM key; history cache lives in IndexedDB; LAN direct connections are skipped in favor of WSS Relay; and push notifications use standard VAPID Web Push with fixed generic copy (zero plaintext on push servers, matching APNs/FCM guarantees).
