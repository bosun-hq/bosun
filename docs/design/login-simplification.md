# Bosun 登录与设备接入简化方案

> **一句话目标**：新用户登录直接用；老用户换设备 0 确认或点一下手机就行；接远程服务器只敲一条 `bosun login`、不再对配对词；同时绝不破坏「服务器看不到明文、不能冒充你批准执行命令」的安全底线。

---

## 1. 现在为什么这么难用？

Bosun 是端到端加密产品：聊天内容只有你自己的设备能解密，服务器只能传密文；远程电脑执行敏感命令也只认你手机/电脑的亲笔签名。但现在的实现把很多**本可以隐藏的密码学步骤直接丢到了用户脸上**：

- **首次注册卡死在恢复码**：连一条消息都还没聊，就逼你抄 32 位随机字符、再抽考第 3 组和第 6 组。
- **只能收邮件验证码**：服务端早已支持 Passkey 和 GitHub 登录，但桌面/手机端没接，每次登录和改设置都要切邮箱抄 6 位码。
- **新设备登录老是失败、还要点七八下**：手机一锁屏，服务端就不发推送直接报错 `no_sponsor`；就算手机亮着，两台设备也要来回点 4 步、弹 3 个窗、等两次防误触倒计时。
- **远程服务器接入太分裂**：有 `bosun join`、`--words`、`--invite`、`--sign-in` 等 5 条路，动辄抄 16 位短码、对 6 个英文词、在终端连敲两次 `y`、甚至跨「终端 + 浏览器 + 客户端」三个软件。
- **换恢复码和退出登录也有坑**：换码要收两轮独立邮件验证码、还要全部活跃设备 30 秒内同时在线；退出登录不清理设备列表，久而久之留一堆「僵尸设备」。

哪些是真的省不掉的？只有三条：**① 新设备必须通过服务器看不到明文的方式拿到你的加密钥匙（或由旧设备批准）；② 远程服务器必须由你的一台客户端批准加入；③ 如果只有一台设备、不开任何云同步也不留备份，这台设备摔坏了服务器确实数学上救不回来。** 其余摩擦全是工程与界面可以消掉的。

---

## 2. 我们选哪个方案？

我们比较了 4 条路线，选定 **方案 D（分层自动选路，兼顾省事与端到端加密）**：

| 方案 | 一句话说明 | 优点 | 为什么选 / 不选 |
|---|---|---|---|
| 方案 A：只靠苹果/安卓系统云同步 | 把恢复钥匙静默存进 iCloud 钥匙串 / 安卓加密备份 | 同品牌设备登录 0 确认 | 跨生态或 Linux 一秒打回 7 步原型 |
| 方案 B：只做手机推送一键批 | 不存任何云备份，靠推送唤醒旧设备单屏确认 | 最纯粹的端到端，老账号零迁移 | 首屏不抄恢复码时，单设备用户极易丢全部历史 |
| 方案 C1：只做加密恢复口令 | 用户设一个口令加密恢复钥匙存云端 | 跨平台一致 | 每次新设备都得记并输口令，弱 PIN 怕拖库爆破 |
| 方案 C2：服务器直接代管钥匙 | 服务器帮存一份钥匙，高阶用户可关 | 表面最省事 | **直接排除**：服务器被黑既能看全量明文，又能伪造手机向你的开发机下达任意命令（违反安全底线） |
| **方案 D（采用）** | **自动挑最省事的一层：能自动同步就 0 步，不能同步就手机推送点 1 下，单设备延后再提醒备份** | **不破安全底线；同生态 0 确认、跨平台 1 步确认、不丢数据** | **兼顾所有平台，一次性完整落地** |

---

## 3. 改完后用户实际怎么用（核心流程）

### 3.1 首次注册：登录完直接开用
1. **登录屏**（`登录 Bosun`）：支持通行密钥、GitHub 登录或邮箱 6 位验证码（桌面底部保留「继续以本地模式使用」）。
2. **直接进入工作区**：后台静默生成账号加密钥匙、写入系统加密同步（若可用）、桌面自动接好本机 `bosund`。**首屏不再弹出恢复码。**
3. **不打扰的延迟提醒**：只有当「你是单设备且没开系统云同步」并且真正开始产生第一条云端对话或接入第一台远程服务器后，工作区顶部才出现一条可关闭横幅：
   > `这台设备是目前唯一的加密钥匙。再登录一台设备或设置恢复口令，换机不丢记录。` `[去备份]` `[稍后]`

### 3.2 老用户在新设备登录：0 步 或 点一下手机
- **情况 1（同生态开启同步，如 Mac ↔ iPhone）**：登录完自动拉回同步的钥匙，**0 次确认直接进入**。
- **情况 2（跨平台或未开同步，如 Mac → Linux）**：
  - 不再让你先选「用设备批准还是恢复码」，系统自动向你的手机/其他设备发推送：**`有新设备请求加入你的账号`**（推送里不含设备名等明文）。
  - 新设备屏幕显示一组 6 位数字（如 `482 915`）和一个二维码。
  - 手机点开推送，只弹**一屏**：显示新设备名称（`MacBook Pro · macOS`）和 **3 个数字按钮（1 真 2 假）**。你对照新设备点一下正确的那组数字（或者直接用手机扫一下新设备的二维码），**点完两台设备立刻完成**，新设备自动进入工作区。
  - 底部保留小字入口：`身边没有其他设备？使用恢复口令或恢复码`。

### 3.3 接入一台机器（`bosund`）：告别配对词
- **本机桌面**：登录时自动接好；如果后来停用过，在客户端「添加设备」里点一下 `这台 Mac / 这台电脑 [一键添加]` 即可。
- **远程服务器（统一一条 `bosun login`）**：
  - **手边有手机（默认）**：终端敲 `bosun login` 显示一个二维码（配对密钥藏在链接 `#fragment` 里，不会发给服务器）。手机扫一下直接拉起 Bosun，点一下 `[添加机器]` 就完成。
  - **纯终端 / SSH 没手机**：按回车（或 `bosun login --headless`），终端输邮箱收验证码 → 手机收到推送单屏 3 选 1 点一下 → 终端显示 `确认将 dev-box 接入 d***@example.com? [回车确认]`，敲一下回车完成。
  - **从客户端主动发起**：客户端生成 12 位一次性短码，远端跑 `bosun login --code` 后把短码粘进标准输入（不写进命令行参数，防进程列表泄露），客户端点一下确认完成。
  - 旧 `bosun join` 全部子参数保留兼容，不再作为推荐入口。

### 3.4 所有设备都丢了 & 设置页管理
- **全设备丢失**：若开了系统加密同步，新机登录自动找回；否则在恢复页输入自己设过的**恢复口令**或 **32 位 / B1 恢复码**（自动兼容 `I/L→1`、`O→0` 误输入）找回全部历史。
- **设置 → 备份与恢复**：一眼看清当前状态（`已开启自动备份` / `已设置恢复口令` / `已有多台设备互为备份` / `尚未备份`）；可随时通过本机指纹/面容导出恢复码、设置恢复口令（≥10 位高熵口令或 4 词短语），也提供高安全开关 **`仅本地保管恢复密钥`**（清云同步与密文盒并轮换新码）。
- **退出登录**：多设备联网时默认勾选「同时从设备列表移除这台设备」（消灭僵尸设备），同步注销服务端 Web 会话，移动端离线不再卡住不让退出。

---

## 4. 一次性完整落地与兼容性

- **零破坏兼容**：账号根密钥、恢复码格式（32 位与 `B1`）和 `DeviceList` 签名链完全不变；老账号、老恢复码、在线设备和旧版客户端/守护进程全部继续正常工作，老账号升级后立刻享受推送唤醒与单屏审批，导入一次旧恢复码或轮换一次即可补开自动同步/口令盒。
- **一次性完整交付（不再分期）**：
  - **无感首屏与延迟提醒**：去首屏强制恢复码 + 工作区延迟备份横幅（单设备且未开启自动同步/口令盒、产生首条云端线程或机器后出现，可暂缓 7 天）。
  - **自动分层入网（L1 / L2 / L3）**：Apple Data Protection 钥匙串独立同步槽（`dev.bosun.recovery-sync`，与本地设备私钥隔离，未签名/非 Apple 平台静默降级）+ 服务端推送唤醒与待批队列 + `pairV1` 单屏 3 选 1 审批（1 次误选即关房并冷却 5 分钟）+ Argon2id 零知识恢复口令盒 + 离线/免邮箱恢复码直通。
  - **设置页管理与机器登录**：设置 → 备份与恢复（状态展示、设置/更换/删除恢复口令、随机 4 词生成、「仅本地保管恢复密钥」开关）+ `bosun login`（QR / 邮箱免配对词 / `--code` stdin 短码）+ 全部 13 处现存缺陷修复。

---

## 附录 A：现状详细清单（代码核实）

> 代码基线：`origin/main` `4168ac8a`。

| 场景 | 现状步骤与核心调用 | 保护的目标与痛点 |
|---|---|---|
| **首次注册** | 邮箱 (`POST /api/auth/email-otp/send-verification-otp`) → 6 位 OTP (`sign-in/email-otp`) → `prepareFirstDevice` 生 16B `E` 立即清零 `root`/`rbox` (`first-device.ts:230`) → 强制展示 32 位码并勾选 → 强制回填第 3/6 组 (`onboarding.ts:311`) → 写日志、`POST /v0/accounts`、WS 写 `key(k1)`/`grant`/`key_active` → 桌面 `local-relay.sock` 自动附着 `bosund` | 防未抄码丢机、崩溃续跑；痛点：4 屏 + 抄码考试 + 原生未接 Passkey/GitHub |
| **第二台设备** | 邮箱 + OTP → `JoinChoice` 手选 → 开 `pair_open(rv)` + `POST /v0/join-announcements`（仅查内存 `sponsorSockets`，不发推送）→ 桌面点浮条再点「开始验证」→ CPace 算 6 位 SAS → 两端各等 700ms 点确认 → Sponsor 再弹 `confirm-client` 等 700ms 点批准 → 签 `add` + 全量 `grant` | 防服务端 MITM、落实客户端签名审批；痛点：7 屏 8+ 点击、锁屏手机必报 `409 no_sponsor` |
| **全设备丢失** | 仍须先过邮箱 + OTP → `JoinChoice` 选恢复码 → `recoverJoinedDevice` (`joined-device.ts:102`) 走 `mode:"recovery"` 验链、解 `RecoveryHistory` 与托管 `grant`、`root` 签 `add`、重授 `grant(self)` | 无在线设备时离线接管；痛点：丢登录方式无入口、无 `k1` 时砖号 |
| **换恢复码** | 设置 → 登录方式第 1 次邮箱 OTP → 填旧恢复码 + 第 2 次邮箱 OTP → 30 秒广播全活跃设备均须在线回复 → 展示 67 位 `B1` 码并全文回填 → `POST /v0/recovery/rotate` | 双因素 + 防旧设备验链失败；痛点：2 轮 OTP、任一设备离线即拒、放弃未接 `/abort` |
| **机器接入** | 5 条割裂路径：同机自动附着（但 `MachineDialogs.tsx` 漏画手动本机按钮）；`bosun join` 16 位短码/QR + 核 `idCode`；`--words` 6 词；`--invite` 贴命令 + SAS + 双 `y`；`--sign-in` 浏览器 10 位码 + 在线客户端 SAS（9+ 步） | 128-bit CPace / SAS 防 MITM，双 `y` 防入错号；痛点：门槛过高、路径混乱 |
| **退出登录** | 桌面解绑本机、移动端强制联网注销推送（离线拒退）、清本地密钥与 SQLite；`bosun sign-out` 清本地状态；均不签 `revoke`、不调 `/api/auth/sign-out` | 清本地明文；痛点：留僵尸设备、Web 会话残留、离线手机退不出 |

---

## 附录 B：协议最小改动、实现分解与测试要点

### B.1 协议改动（实施前须开 `contract` issue 评审，全部向后兼容）
1. **`GET /v0/accounts` 新增可选字段**：`sponsorReachable`（活跃 WS 或有推送令牌）、`pairV1: true`、`vaults`（密文盒元数据，不含密文）；旧字段 `sponsorOnline` 不变。
2. **推送与待批队列**：`apps/push/src/gateway.ts` 新增固定推送类型 `device_join: "A new device wants to join your account"` 与 `account_recovery: "A device was added to your account using a recovery key"`；`apps/account` 内存缓存未过期 `join_announce`（≤5 分钟，每账号 ≤3 条），推送唤醒并在 WS 重连后自动补发；凡 `mode: "recovery"` 新增设备必推送 `account_recovery` 告警。
3. **配对协议 `pairV1`**：`pair_open` / `pair_join` 可选传 `proto: 1` → `pair_peer` 回 `proto: min(...)`（旧端自动退回 `proto: 0`）。`proto: 1` 时将 `proto: 1` 绑定进配对上下文 `ci`，CPace 后 Joiner 先加密发 `join_preview { name, platform, role, device }`；Sponsor 单屏展示并强制校验最终 `join_request` 与 `join_preview` 逐字段一致。
4. **机器登录与恢复盒**：新增 `/v0/machine-sign-in/email/start|verify`、`/m/pair`（配 AASA/`assetlinks.json`）；新增 Postgres 迁移与表 `account_key_vaults` 及 `/v0/accounts/vault[/:slot]`（`GET /v0/accounts/vault` 与 `DELETE` 均须活跃客户端 `Bosun-Device` Ed25519 签名，`PUT` 强制校验设备签名与单调递增 `rev` 防回滚与篡改，`GET /:slot` 按账号限流，`recovery_rotate` 自动清旧代）。
5. **建号中断自愈**：`recoverJoinedDevice` 允许仅有 `genesis` 无 `k1` 时补发 `k1`/`key_active`。

### B.2 文件级实现分解
- **共享包（~790 行）**：`packages/crypto/src/{index.ts,argon2.ts}`、`packages/protocol/src/schemas.ts`、`packages/identity/src/{first-device.ts,vault.ts,pairing.ts,pair-code.ts}`。
- **服务端（~790 行）**：`apps/push/src/gateway.ts`、`apps/account/src/{pg-accounts-schema.ts,vaults.ts,server.ts,pair.ts,machine-sign-in.ts,accounts.ts}`。
- **守护进程（~495 行）**：`apps/bosund/src/{login.ts,machine-sign-in.ts,join.ts,cli.ts}`。
- **客户端（~2,180 行）**：`apps/client/ext/credentials/src/*`、`apps/client/ext/webauthn/*`、`apps/client/src/enrollment/*`、`apps/client/src/ui/{enrollment,mobile/account,settings}/*`。

### B.3 核心测试清单
- 密文盒参数下限 / AAD 篡改 / 错口令拒解；`pairV1` 字段不一致硬中止、3 选 1 连续 2 次误选关房；`#fragment` 秘密不进 URL 查询参数；`bosun login --code` 秘密不进 argv。
- 锁屏设备推送唤醒与重连补发；无明文日志审计；`genesis` 后崩溃自愈不砖号；新旧客户端/守护进程/服务端 5 组交叉兼容矩阵；macOS / iOS / Android / Linux 无头实测。

---

## 附录 C：独立 Review（方案风险 + 现存代码缺陷）

### C.1 方案 D 风险与缓解
| 级别 | 风险与触发场景 | 缓解办法 |
|---|---|---|
| **Critical** | **OS 同步钥匙串扩大根密钥信任边界**：Apple ID / Google 账号与锁屏恢复因子连同邮箱被攻破时，攻击者可拉取 `E` 静默入链并签发命令审批。 | 设备私钥永远 `ThisDeviceOnly`；凡 `mode:"recovery"` 自动入链必向其他活跃设备发不可关闭告警推送；提供「仅本地保管」一键清同步并轮换；写入 `docs/threat-model.md`。 |
| **High** | **无同步单设备丢机**：Linux / 未签名 macOS / 关 iCloud 用户忽略横幅后坏盘永久丢数据。 | 出首条云端线程/远端机器即弹横幅，暂缓后每 7 天或每 5 条线程复现。 |
| **High** | **3 选 1 盲点误批**：盗号者触发推送，用户随手乱点有 1/3 概率点中。 | 3 按钮中性样式无主色高亮；显著标出设备名/平台；第 1 次误选即关房并冷却 5 分钟。 |
| **High** | **口令盒拖库离线爆破**：弱口令在 DB 泄露后被 GPU 跑出 `E`。 | 禁止 6 位纯数字 PIN，强制 ≥10 位高熵口令或 4 词短语 + Argon2id (≥64MiB)。 |
| **High** | **老用户误删纸质恢复码**：误以为升级后旧账号已自动同步。 | 状态按实际已写入校验计算，老账号明示「尚未自动备份，导入旧码可开启」。 |
| **Medium** | **PRF / macOS 签名碎片化与并发竞态**：未签名 macOS 报 `-34018`；多设备并发自动恢复触发 `seq_conflict`；扫码器截断 `#fragment`。 | Apple 独立同步槽遇到 `-34018` 静默降 L2，不阻断本地登录；压测 `seq_conflict` 重试；PRF 按 `prf:<credHash>` 分槽；窄终端自动退回邮箱/`--code` 且不打裸 URL。 |
| **Low** | **内存待批队列随重启丢失**：发布重启时手机点推送房间失效。 | 过期提示新设备点「重新发送」；未来多实例扩容时外置或按 `accountId` 哈希路由。 |

### C.2 读现有代码发现的 13 处现存缺陷
| # | 级别 | 精确位置（`file:line`） | 问题与影响 |
|---|---|---|---|
| **1** | **High** | `apps/account/src/server.ts:1523-1533`、`apps/push/src/gateway.ts:18-24` | `sponsorOnline`/`announce` 只查活跃 WS，不发推送不排队；锁屏手机 100% 报 `409 no_sponsor`。 |
| **2** | **High** | `apps/client/src/enrollment/joined-device.ts:45-50, 127-155` | `recoverJoinedDevice` 强要求已有 `activeAccountKey` 且不补 `k1`；写 `genesis` 后崩溃丢机永久砖号。 |
| **3** | **High** | `apps/client/src/enrollment/recovery-rotation.ts:294-306` vs `apps/account/src/server.ts:1477-1512`, `accounts.ts:683-687` | 客户端 `abandon()` 未调服务端已实现的 `POST /v0/recovery/rotate/abort`，中断轮换永卡 `unresolved`。 |
| **4** | **High** | `apps/account/src/machine-sign-in.ts:6, 30-31, 44, 54-60` | `approve()` 分钟限流与 `MAX_PENDING = 256` 全局共享，单攻击者可 DoS 全站机器登录。 |
| **5** | **Medium** | `apps/account/src/accounts.ts:616-620` | `announce()` 在校验 Sponsor/限流前就消耗 `BosunMachine` 令牌，遇 `409/429` 直接作废令牌。 |
| **6** | **Medium** | `apps/client/src/enrollment/onboarding.ts:311-326` | `confirmGroups` 硬编码第 3/6 组并用内存绕过随机抽查；未做 Crockford 别名归一（`I/L→1`, `O→0`）。 |
| **7** | **Medium** | `apps/client/src/enrollment/login-methods.ts:249-259` vs `apps/account/src/accounts.ts:561-567` | 客户端把 `email` 排除在保留方式外，与服务端 `verifiedEmail` 规则冲突，错误拦截删唯一 Passkey/GitHub。 |
| **8** | **Medium** | `apps/client/src/identity/index.ts:107, 892`、`desktop.ts:481-495, 540-565`、`live-session.ts:1390-1395` | `identity.joined` 永不清除，已加入设备每次冷启动多开 2 条 WS 全量重拉 `grant`，`LiveSession` 再开第 3 条重拉。 |
| **9** | **Medium** | `apps/client/src/ui/settings/LoginMethodsPage.tsx:991`、`onboarding.ts:451-461` | 文案称丢所有登录方式可用恢复码找回，但客户端只能在登录成功后进入恢复页。 |
| **10** | **Medium** | `apps/client/src/enrollment/provisioning-relay.ts:183-222`、`desktop.ts:220-234` | 关闭/退出均不调 `/api/auth/sign-out` 毁 Web 会话、不自吊销留僵尸设备；移动端离线禁止退出。 |
| **11** | **Medium** | `apps/client/src/ui/enrollment/OnboardingForms.tsx:23-50`、`MobileEnrollment.tsx:35`、`login-methods-port.ts:20-34` | 桌面仅画邮箱 OTP，手机未传 `methods`，`PasskeyPlatform` 未实现，原生三端用不了 Passkey/GitHub。 |
| **12** | **Low** | `apps/client/src/enrollment/sponsor.ts:200-216` vs `MachineDialogs.tsx:186-275` | `connectLocal()` 与 `connect-local` 视图已实现但 UI 未渲染，成为不可达死代码。 |
| **13** | **Low** | `apps/account/src/accounts.ts:709` vs `accounts.ts:391-393, 677-679` | 常规鉴权调 `getSession` 未传 `disableCookieCache: true, disableRefresh: true`。 |
