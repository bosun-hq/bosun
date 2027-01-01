# Bosun Artifacts 设计与协议草案

## 1. 目标、范围与硬性约束

Bosun Artifacts 让运行在任意机器（macOS / Linux）上的 Agent（Claude Code / Codex / DSH）产出比终端/纯文本更适合阅读与交互的产物（报告、PR walkthrough、交互式图表板、多文件静态站、待勾选的方案问卷等），并以**端到端加密**的方式同步到你自己的 macOS、Linux、iOS 客户端查看和回传回答。

### 明确边界（已确认）

1. **加密的 Artifact 只在账号内可见，网页另有公开地址**：每个 Artifact 都端到端加密，只有账号内有该线程密钥的设备能打开。`html` 和 `site` 默认还会发布到 here.now，知道链接的人都能打开（见 [协议 §3.6.3](protocol.md)）。用户可以在「设置 › 发布网站」关闭，agent 也可以用 `public: false` 不公开某一页。
2. **Bosun 的服务端看不到明文**：正文（单文件或未压缩 `.tar`）由 `bosund` 分块加密上传到现有 §3.6 对象存储（`ThreadBlobTransfers`），标题、类型、入口页与 `fileKey` 全在线程加密记录内，`bosun-relay` 和 `apps/api` 只见密文和既有明文信封头。
3. **时间线卡片 + 右侧/详情页单 WebView 渲染**：聊天消息流里只画轻量原生卡片（遵循 `docs/chart-spec.md`「不在消息流里直接运行自定义 HTML」）；点击卡片在桌面右侧面板（`SplitTab`）或 iPhone 推入页（`MobileRoute`）打开。Markdown / Text 走原生 `TextView` / `CodeText`；HTML / `site` 走双层沙箱 `<WebView>`。
4. **第一版全量能力**：
   - 单文件 `html`、`markdown`、`text`（≤16 MiB）
   - 多文件静态站 `site`（未压缩 `.tar` 永不解包落盘，≤50 MiB 且 ≤2000 文件）+ 单张图片/PDF 自动封装为单页 `site`
   - 沙箱 `localStorage` / `sessionStorage` 内存垫片 + 客户端本地持久化（2 MiB LRU）
   - 页面向原发布会话双向回传回答：`bosun.reply({ text, data })`（客户端设备 Ed25519 签名）
5. **沙箱外联策略**：沙箱内不封锁外联 CDN / 外部公开资源（如 jsdelivr / unpkg / esm.sh 等图表库）；安全边界依靠 `sandbox` opaque origin（**无 `allow-same-origin`**）、`nosniff`、`no-referrer`、NSH `webview.hosts: ["127.0.0.1"]` 顶层导航隔离，以及外层可信壳的闭包私有 `hostToken`。

---

## 2. 产物形态、打包与加密存储

### 2.1 四种 `kind` 与大小闸门

| `kind` | 适用输入 | 体积上限 | 客户端渲染方式 |
|---|---|---|---|
| `html` | `.html` / `.htm` 单文件（UTF-8 文本） | 16 MiB | 双层沙箱 `<WebView>` |
| `markdown` | `.md` / `.markdown` 单文件（UTF-8 文本） | 16 MiB | NSH 原生 `TextView`（复用 `FilePanel`） |
| `text` | 其它 UTF-8 文本文件或 stdin | 16 MiB | NSH 原生等宽代码/文本视图 |
| `site` | 目录（含 `index.html` 或根下唯一 `.html`/`.htm`）、现成 `.tar`、或单张图片/PDF 自动包装 | 内容累计 50 MiB、文件数 ≤2000、归档总字节 ≤52 MiB（低于 `@bosun/crypto` 的 `MAX_BLOB_PLAINTEXT_BYTES = 64 MiB`） | 本地 Rust `ext/artifact-host` 不解包流式静态服务 + 双层沙箱 `<WebView>` |

### 2.2 打包与安全校验

1. **目录打包（`site`）**：
   - 按文件名排序确定性遍历，**跳过符号链接并记录告警**；只收普通文件与目录。
   - 校验规整路径不含 `..`、绝对路径段、NUL 或控制字符；拒绝 symlink / hardlink / 设备节点 / FIFO。
   - 入口页规则：根目录存在 `index.html` 则为 `index.html`；否则根目录下必须恰好只有 1 个 `.html` 或 `.htm` 文件，否则报错拒绝。
   - 打成**未压缩 `.tar`**，整包作为一个加密 blob 上传；**服务端和客户端全程不按 tar 成员名解压写磁盘**，彻底消除路径穿越写盘面（Zip Slip）。
2. **媒体单文件自动包装**：
   - 未显式指定 `kind`（或指定 `site` 且非 `.tar`）时，扩展名为 `png`/`jpg`/`jpeg`/`gif`/`webp`/`svg`/`pdf`（大小写不敏感）的单文件，在内存里自动封装为 2 文件 `.tar`（生成的居中 `index.html` + 规范化文件名原件），以 `kind: "site"`、`entry: "index.html"` 发布。
   - 其它非 UTF-8 二进制单文件直接拒绝，并提示「可放入带 `index.html` 的目录以 `site` 发布」。
3. **单文件与加密对象存储（复用 protocol §3.6 与 §7.1）**：
   - 所有 Artifact 正文统一经 `@bosun/crypto` `sealBlob` 分块加密（随机 32 字节 `fileKey`），通过 `ThreadBlobTransfers`（带 `thread` 归属作用域）执行 `blob_put` → `PUT /v0/blobs/<blob>` → `blob_commit`。
   - **顺序保证**：必须在 `blob_commit` 成功后才向线程日志追加 `artifact` 记录（同 §3.6 附件顺序约束）。
   - **保活与删除**：写入端快照维护（`SnapshotMaintenance`）与客户端打开线程时把未删除 Artifact 的 `blob` 一并纳入 `blob_touch`（每 30 天续期 90 天保留期）；删除线程时按 §7.1 随线程作用域一并清理。

---

## 3. 协议契约草案（拟并入 `docs/protocol.md` 与 `packages/protocol`）

> 协议契约以 [协议参考](protocol.md) 为准。

### 3.1 新增记录类型 `artifact`（§3.3）

在 `ITEM_KINDS` 中新增 `"artifact"`；在 `ThreadWriter` 中归类为 `AUTHORITATIVE`（不截断、不降级）。

- `item` 固定格式：`"art_" + ulid`（`[A-Za-z0-9_-]{1,96}`，满足 `MAX_RECORD_ID_LENGTH = 128`）。
- **原地更新模型**：同一 `artifact` 的每次更新（`v2`、`v3`…）以**相同的 `item` ID** 写入新记录，版本号单调递增；删除时以相同 `item` ID 写入 `status: "cancelled"`、`data.state: "deleted"`（不携带旧 `fileKey` 之外的新 blob）。客户端按 `item` 折叠为时间线里的一张最新卡片，并在 `version > 1` 时生成一条轻量的版本更新事件行。

**发布 / 更新示例（`status: "completed"`）：**

```json
{
  "item": "art_01KD8V2X9G4T5N7Q2R8W3Y6Z1A",
  "kind": "artifact",
  "run": "run_7",
  "ts": 1796115600000,
  "status": "completed",
  "data": {
    "artifact": "art_01KD8V2X9G4T5N7Q2R8W3Y6Z1A",
    "version": 2,
    "state": "active",
    "title": "支付回调 500 调查报告",
    "artifactKind": "site",
    "entry": "index.html",
    "files": 6,
    "bytes": 184320,
    "sha256": "b64url(sha256 of plaintext)",
    "blob": "b64url(sha256 of ciphertext)",
    "fileKey": "b64url(32 bytes)",
    "replies": true,
    "updatedAt": 1796115600000
  }
}
```

**删除示例（`status: "cancelled"`）：**

```json
{
  "item": "art_01KD8V2X9G4T5N7Q2R8W3Y6Z1A",
  "kind": "artifact",
  "ts": 1796116200000,
  "status": "cancelled",
  "data": {
    "artifact": "art_01KD8V2X9G4T5N7Q2R8W3Y6Z1A",
    "version": 2,
    "state": "deleted",
    "title": "支付回调 500 调查报告",
    "artifactKind": "site",
    "deletedBy": "dev_mac_...",
    "updatedAt": 1796116200000
  }
}
```

校验规则（`packages/protocol/src/artifact.ts`）：
- `data.artifact === body.item`，且匹配 `/^art_[A-Za-z0-9_-]{1,96}$/`。
- `version` 为安全正整数 `>= 1`；`title` 非空且 ≤ 200 字符、不含控制字符与孤立代理项（写入侧由 `normalizeArtifactTitle` 规范化）。
- `artifactKind` ∈ `["html", "markdown", "text", "site"]`。
- `state === "active"` 时：`status === "completed"`，`blob` 与 `fileKey` 通过 `isBlobId` 校验，`storageId` 可选且遵循 §3.6.1（默认缺省走内部/Better Upload 存储，开启外部 S3 时为 `stg_<26 base32>`），`sha256` 为 32 字节 canonical base64url，`bytes` 符合单文件 ≤16 MiB 或 `site` ≤52 MiB；`artifactKind === "site"` 时必填合法相对路径 `entry` 与 `1 <= files <= 2000`。
- `state === "deleted"` 时：`status === "cancelled"`，不得携带新 `blob`/`fileKey`/`storageId`。
- `replies` 仅当 `artifactKind` 为 `html` 或 `site` 时允许为 `true`。

### 3.2 签名命令 `artifact_reply`（§5.2，仅客户端设备可发）

页面通过 `bosun.reply({ text, data })` 提交回答后，客户端构造并由**客户端设备私钥 Ed25519 签名**的 `CommandEnvelope` 发送到原线程所属机器的 `bosund`：

```json
{
  "op": "artifact_reply",
  "thread": "thr_...",
  "artifact": "art_01KD8V2X9G4T5N7Q2R8W3Y6Z1A",
  "version": 2,
  "text": "选方案 B，优先保证幂等性",
  "data": { "choice": "B", "notes": "keep idempotency" },
  "origin": "user"
}
```

闭集校验与执行规则（见 Bosun §5.1）：
- **角色闸门**：加入 `CLIENT_OPS`（只认已认证的客户端设备，机器端和父 Agent 不可伪造）。
- **目标锁定**：`bosund` 校验 `artifact` 属于 `thread`、当前 `state === "active"` 且 `replies === true`；不存在返 `not_found`，已删除返 `artifact_deleted`，不支持回复返 `invalid`。
- **载荷限制**：
  - 去空白的 `text` 与非 `null` 的 `data` 至少存在一个。
  - `JCS({ text, data })` UTF-8 字节数 ≤ **64 KiB**（`65536`），否则 `too_large`。
  - `data` 递归/迭代嵌套深度 ≤ **32** 层（否则 `invalid`）；pretty-print 格式化后计数 ≤ **256 KiB**（流式计数不先分配整串，否则 `too_large`）。
- **去重**：直接复用 Bosun §5.1 的 7 天 `(from, id)` 命令账本（客户端每次 `bosun.reply` 生成唯一 `commandId`，重试复用同 `id`）。
- **投递与自动恢复**：复用线程既有 `send` 投递与恢复管线（运行时活跃中按 `queue` 排队或投递；进程已停止则走原生 `resume` / 上下文恢复再投递；线程已归档或已删除返 `thread_archived` / `not_found`）。
- **回注 Agent 的文本格式与 Provenance 围栏**：
  - 在写入线程日志的 `user_message.data` 上附带可选只读字段 `via: { kind: "artifact", artifact, version }`（UI 可据此显示来源标签）。
  - 送入运行时的提示文本采用动态长度反引号围栏（长度 `max(3, 最长连续反引号 + 1)`），防页面正文伪造消息头：

````text
[artifact reply] Sent from your published artifact "<title>" (art_..., v2) while you were viewing it in Bosun. What the page sent is below; page scripts can send without a click.

```text
<text>
```

```json
<pretty-printed data>
```
````

- **`command_result` 返回（遵循 §5.5 既有格式）**：成功返 `{ op: "command_result", replyTo, outcome: "accepted", disposition: "dispatched" | "queued", thread, item: "msg_...", run?, at }`；投递不确定返 `outcome: "indeterminate", reason: "delivery_unknown"`；失败返 `outcome: "rejected"` 与结构化 `reason`：`not_found` | `artifact_deleted` | `thread_archived` | `read_only_thread` | `too_large` | `invalid` | `busy` | `unavailable`。

### 3.3 客户端签名管理命令 `artifact_delete`（§5.2）

用户在客户端卡片或面板点击删除 Artifact 时发送：

```json
{
  "op": "artifact_delete",
  "thread": "thr_...",
  "artifact": "art_01KD8V2X9G4T5N7Q2R8W3Y6Z1A",
  "origin": "user"
}
```

仅 `CLIENT_OPS` 可发；`bosund` 校验归属后在线程日志追加 `state: "deleted"` 记录（幂等：已删除直接返回 `accepted: applied` 并附带 `thread` 与 `item`）。

### 3.4 `bosund` 内置 MCP 工具（`bosun_artifacts`）与 CLI（`bosun artifact`）

参考 `apps/bosund/src/recall/tools.ts` 与 `apps/bosund/src/subtasks/mcp.ts`，在每个运行时会话自动注入 MCP 服务器 `bosun_artifacts`（与 `bosun_tasks`、`bosun_recall` 并列），并与 `bosun artifact` CLI 共用同一套 `bosund` 内部实现：

| MCP 工具 | CLI 等价命令 | 参数 | 行为与约束 |
|---|---|---|---|
| `publish_artifact` | `bosun artifact push <file\|dir\|-> [--title T] [--type K] [--id ID] [--json]` | `{ path?, content?, title?, kind?, id? }` | `path` 与 `content` 二选一；`path` 须为当前线程允许工作区或线程 scratch 目录内（拒绝符号链接逃逸，复用 `apps/bosund/src/files/path-policy.ts`）；带 `id` 时原地更新（仅允许更新本线程创建的 artifact）；只读模式（`readOnly`）拒绝写入并返 `read_only` |
| `list_artifacts` | `bosun artifact list [--json]` | `{ includeDeleted?: boolean }` | 列出当前线程的 artifact（`id`、`version`、`kind`、`title`、`bytes`、`state`、`updatedAt`） |
| `delete_artifact` | `bosun artifact rm <id>` | `{ id }` | 将本线程内指定 artifact 标记为 `deleted` |

Bosun 给每个会话的说明要求 Agent：做好给用户看的 HTML 页面、报告或静态站点后直接 `publish_artifact`，改动后用同一个 `id` 更新，不要另开本地服务器或只给 localhost 地址。

账号存储里没有产物文件时，客户端用 `fs.readAttachment` 向生成它的机器读取（`docs/protocol.md` §5.6.5），机器随后补传。不超过 1 MiB 的产物，存储 1 秒内没有给出内容时也会同时问这台机器一次，先通过校验的那份生效。桌面端在生成它的电脑上直接读取后台服务留下的密文，不发请求。网页端从存储下载需要存储桶允许网页来源跨域读取（见 `apps/api/README.md`）。加入账号之前的线程，其产物随账号副本一起上传；旧版本漏传的，在机器下次连接时补传。

> CLI `bosun artifact` 通过本机 `bosund` 私有 IPC（结合环境变量 `BOSUN_THREAD_ID` 与会话 token）执行；stdout 默认只打印 `artifactId` 一行方便脚本捕获，`--json` 输出完整元数据。所有子进程调用严守硬性规则 #5（argv 数组）。

---

## 4. 客户端沙箱、Rust 回环宿主与 UI 设计

### 4.1 Rust 原生模块 `apps/client/ext/artifact-host`

基于 `apps/client/ext/preview/src/lib.rs` 的成功模式，新增专用模块 `bosun/artifact-host`（与 dev-preview 解耦，避免污染 §5.8.1 的 4 MiB / 禁止外联 / Cookie 约束）：

- **监听与隔离**：每次打开一个 HTML/`site` Artifact 绑定独立的 `127.0.0.1:0`（支持 **macOS、Linux、iOS** 三端进程内回环）。
- **无 Cookie 路径令牌**：所有路由挂在 `/s/<128-bit-random-token>/...` 下，**不设任何 Cookie**，根除 `dev-preview-bridge.md` 中指出的 Cookie 跨端口泄露面；校验 `Host === 127.0.0.1:<port>`，拒绝非 `GET`/`HEAD`、拒绝 `Upgrade`/请求体、拒绝 `..`/`%2e`/`%00`。
- **零拷贝直读本地加密缓存（不经 QuickJS）**：
  - 客户端先将 blob 下载解密并校验明文 `sha256`，写入应用私有缓存目录（0600 权限，退出/清理时回收）。
  - `artifactHost.start({ filePath, kind, entry, artifactId, title, themeCss, colorScheme, storageSeedJson })` 返回 `{ id, origin, shellUrl, hostToken }`。
  - **单文件 `html`**：直接读缓存文件，在 `<head>` 开头（保护 UTF-8 BOM 与前 1024 字节 `<meta charset>`）注入 Bosun 主题变量样式、`storage-shim.js`（预置 `origin`）、以及 `/s/<token>/bosun-sdk.js` 引用支持。
  - **多文件 `site`**：Rust 直接按 512B tar header 顺序扫描成员表（启动时一次性建内存偏移索引 `HashMap<String, (offset, len)>`），收到 `/s/<token>/a/<id>/<path>` 时 `seek + take` 流式回写（支持到 16 MiB 单成员），HTML 成员自动注入主题与 storage shim；**永不解包到文件系统**。
- **固定响应头（全部 artifact 文件统一加）**：
  ```http
  Content-Security-Policy: sandbox allow-scripts allow-popups allow-forms allow-modals allow-downloads
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Access-Control-Allow-Origin: *
  Cache-Control: no-store
  ```
  （不给 `allow-same-origin`；不加 `connect-src`/`script-src` 封锁，以便加载外部 CDN；`ACAO: *` 确保 opaque origin 下的 `site` 能 `fetch` 同站 JSON/数据。）

### 4.2 双层沙箱与通信桥（已通过 macOS NSH 0.6.1 真窗口实测）

```text
NSH <WebView src="http://127.0.0.1:<port>/s/<token>/shell" incognito>
  │  capabilities.webview.hosts = ["127.0.0.1"]
  │  (主框架有 window.nsh.postMessage，且仅可信外层壳持有闭包私有 hostToken)
  └── <iframe sandbox="allow-scripts allow-popups allow-forms allow-modals allow-downloads"
              referrerpolicy="no-referrer"
              name="bosun-storage:{v:1, id, local, session}"
              src="http://127.0.0.1:<port>/s/<token>/a/<id>/<entry>#bosun_ch=<channel>">
        │  opaque origin ("null")；实测 window.nsh === undefined
        │  - localStorage / sessionStorage → storage-shim.js（内存 + 同步更新 window.name + postMessage 写外层壳）
        │  - window.bosun.reply({ text, data }) → postMessage(channel) → 外层壳 → window.nsh.postMessage(hostToken) → TSX
        │  - TSX 限流（1 在途、60s ≤ 5 次）→ 设备签名发送 artifact_reply → webViewRef.postMessage(result) → Promise resolve
        │  - 主题切换 → TSX webViewRef.postMessage({ type: "bosun.theme", css, colorScheme }) → 实时换肤不刷新页面
```

- **外链点击处理**：在注入的轻薄引导脚本里监听带 `http:`/`https:` 的 `<a>` 点击（要求 `event.isTrusted` + 5 秒冷却），通过 `bosun.openLink` 通知 TSX 调用既有 `openExternalLink()` 用系统默认浏览器打开，同时 `<WebView>` 的 `onLoadStart` / `onNavigationStateChange` 守卫保持 `allowsNavigation(url, origin)`（非本回环端口立即 `stopLoading()`）。
- **Storage 持久化（`apps/client/ext/local-store`）**：
  - 新增 `artifact_storage(account, artifact_id, area, data_json, byte_size, last_used_at)` 表（或复用 `settings` 表独立命名空间）。
  - 每个 Artifact 每区上限 5 MiB（垫片与客户端双检，超限抛 `QuotaExceededError`）；全客户端每区总预算 2 MiB，超出时按 `last_used_at` LRU 淘汰最久未用的其它 Artifact 存储并向用户提示。

### 4.3 界面与设计系统对齐（遵循 `skills/design-system/SKILL.md`）

所有新增组件仅使用 `apps/client/theme.json` 与 `apps/client/src/ui/kit.tsx` 的语义 token（不引入原始色值、不加装饰性渐变/图标），交付前按 `skills/design-system/references/validation-checklist.md` 完成浅色/深色、桌面/手机截图核对：

1. **时间线卡片 `ArtifactCard`**（桌面 `apps/client/src/ui/cards/ArtifactCard.tsx` + 手机 `apps/client/src/ui/mobile/cards/ArtifactCard.tsx`）：
   - 结构克制：类型图标（`file` / `globe` / `table`）+ 标题 + 元数据行（`HTML` / `站点 · 6 个文件` / `Markdown` · `v2` · 大小 · 可交互回复徽标）+ 主动作「打开」。
   - `state === "deleted"` 时降级为静态灰态行「已删除」，点击不可打开。
   - 更新至新版本时原地更新原卡片版本号（如「已更新 v2」），客户端按需展示安静的更新提示。
2. **桌面右侧面板 `SplitTab { kind: "artifact"; threadId; artifactId }`**（`apps/client/src/ui/ArtifactPanel.tsx`）：
   - 顶栏：标题、版本号、刷新/源码查看、导出（复用 `ext/attachment-export`）、删除（带确认）。
   - 若页面发起过 `bosun.reply`，顶栏下方展示简洁回复状态条（发送中 / 已送达 / 已排队 / 失败原因）。
   - 内容区：`markdown`/`text` 走原生 `TextView`/`CodeText`；`html`/`site` 挂载单个 `<WebView>`，关闭标签、切线程或账号登出时立即调用 `artifactHost.stop(id)` 释放监听与句柄。
   - 同时在线程详情卡（`DetailsPanel.tsx`）新增「产物」区块，列出本线程所有未删除 Artifact 方便随时回看。
3. **iPhone 推入页 `MobileRoute { kind: "artifact"; thread: ThreadId; artifactId: string }`**（`apps/client/src/ui/mobile/nav.ts`）：
   - 复用同一套内容渲染器与回复状态条，顶部导航栏提供返回与「导出/删除」菜单。
4. **主题变量注入映射（直接源自 `skills/design-system/SKILL.md` 与 `theme.json`）**：
   - 自动注入 `--background`、`--surface`、`--border`、`--text-title`、`--text-body`、`--text-subtitle`、`--text-description`、`--primary`、`--success`、`--warning`、`--danger`、`--info` 以及 `--font-sans`、`--font-mono`、`color-scheme`，让 Agent 编写的 HTML 页面无需手写样式即可融入 Bosun 浅色/深色视觉体系。
5. **批注（仅桌面宽度的 React 界面）**：运行中的 `html`/`site` 产物右下角有「批注列表」和「添加批注」。
   - 进入批注模式后可以点击元素、划选文字或拖动框选；按住 ⌘/Ctrl 点击可以给同一条批注再选几处，最多 20 处。悬停时元素高亮，名称跟着鼠标走。
   - 工具条可以暂停动画、隐藏标记、复制未解决的批注、清空当前版本的批注（可撤销）。暂停对 CSS 动画、过渡、视频，以及用 `requestAnimationFrame`、`setInterval`、`setTimeout` 驱动的内容有效：到期的 `setTimeout` 等恢复后再执行，`setInterval` 跳过暂停期间的次数。页面里其他用途的定时器也会一起暂停。GIF 图片不会停。退出批注模式会自动恢复播放。
   - 选点、框选、选字和标记定位由注入页面的 `page-script.js` 完成，界面在 `AnnotatedFrame.tsx`，消息校验在 `artifact/annotation.ts`。页面消息必须来自当前 iframe、带有本次运行的 `pass`，且坐标、长度和类型都合法。
   - 位置保存为选择器加元素内的比例；文字保存为所在元素、原文（最多 300 字）和起始位置。都不保存屏幕坐标。找不到时显示「原位置已失效」，不会自动挪到别的元素上。
   - 「评论」只保存。「发给 Agent」用既有的 `artifact_reply` 发一次到产物所属线程，`data.kind` 为 `artifact_annotation`；页面自己的 `bosun.reply` 不能使用这个 `kind`。
   - 批注保存在这台设备的账号存储里（`artifact_annotations.v1:<thread>:<artifact>`），按账号、线程、产物、版本和页面区分，不同步到其他设备，也不会进入导出或发布的文件。没有账号存储时只保留到页面关闭。删除产物会一并删除批注。
   - 送达状态和「已解决」分开记录。只有确定没送达时才能重试；不确定时提示先到会话里核对。
   - 批注文字、草稿和表单里的值都不会交给页面，也不会从页面读取表单值。
6. **自动发布**：写入端（`crates/bosund/src/websites.rs`）发布 `html`/`site` 时同时发布到 here.now，默认用 API 服务端的密钥（`apps/api/src/websites.ts`），账号填了自己的密钥就直接用它。公开地址在记录的 `website` 里，产物面板顶部显示链接。失败时产物照常保存，工具结果会让 agent 改用它自己的发布工具。删除产物或线程会一并删除网站。
7. **手动发布网站（仅桌面端）**：用于没有公开地址的产物，由用户逐次确认。
   - 产物面板顶栏的「发布网站」只在数据源提供 `artifactPublisher`、产物为未删除的 `html`/`site`、线程可写时出现；没有端口时不画按钮。
   - 流程状态机在 `apps/client/src/data/publish-flow.ts`（无 UI 依赖，`tests/client-artifact-publish` 覆盖）：先调用本地的 `targets()`/`preview()`，确认对话框列出目的地（here.now · 个人站点）、完整文件清单与合计、访问范围「知道链接的人都能访问，无需登录」以及文件离开加密链路的说明；只有按下「发布」才以预览的 `digest` 调用 `publish()`。产物版本变化或端口返回 `manifest_changed` 时必须重新预览并确认。
   - 发布进行中关闭对话框或面板不会丢失进度，再次打开可看到进行中或结果；失败按 `code` 给出下一步（同 digest 重试、重新预览、打开发布设置、到 here.now 检查），只显示端口的固定文案。
   - here.now API 密钥在「设置 › 发布网站」录入，存进本机安全凭据存储；连接账号时也加密存进账号设置，供自动发布使用。保存时只校验格式，发布时由 here.now 服务端验证；删除密钥不影响已发布的页面。
   - React 界面用同一套流程（`packages/client-core/src/models/website-publish.ts`）。整理文件、上传和密钥都在桌面端的 Rust 核心里（`bosun-client-core/src/website_publish.rs`），页面拿不到密钥，也拿不到上传链接。
   - React 界面和 Rust 核心不要求自己的密钥。账户按这个顺序选：账号设置里的密钥、只存在这台电脑上的旧密钥、Bosun 的账户（`website_service.rs`，用设备签名请求 `/v0/websites`）。还没读到账号设置时不猜，自己的密钥被拒绝时也不换账户。关闭自动发布不影响手动发布。上面 `apps/client` 的旧界面仍只用本机密钥。
   - 预览写明用的是谁的账户，只向服务端查询 `/v0/capabilities`。服务端没有启用网站、设备未登录或未被认可、网络不通、密钥被拒绝，各有自己的提示。发到 Bosun 账户的网站可以在同一个对话框里撤下；产物有了新版本、或改用自己的密钥之后，以前的网站仍列在那里，可以逐个撤下。删除产物不会撤下它。
   - 连接账号后保存的密钥只存进账号设置，并清掉这台电脑上的旧密钥。
