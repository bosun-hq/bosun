# Full-page settings

The three settings boards are implemented by `SettingsPage`: the complete left navigation, chat preferences, machine detail, and account/devices (including the device action menu and removal confirmation). `ChatSettings.tsx` remains a compatibility entry for the existing shell. These components do not create a new data source or send network requests.

## Parent integration

Files outside this lane were deliberately left untouched. In `src/AppShell.tsx`:

1. Import `SettingsPage` and `SettingsSection` from `./ui/settings/SettingsPage` and `SettingsAccount` from `./ui/settings/AccountPage`.
2. Extend the local settings route beyond `"notifications" | "chat" | null` so callers can open `"machines"` and `"account"`. Keep `store.chatSettingsOpen` true for **every full settings page**, not just chat. Apply the existing `accessibilityElementsHidden` / `pointerEvents: "none"` background guard and Escape handler to the same full-page predicate. This preserves the hidden-thread keyboard protection already covered by `ChatSettings.test.tsx`.
3. Replace the full-page `ChatSettings` instance with:

   ```tsx
   <SettingsPage store={store} close={closeSettings}
     initialPage={settings() as SettingsSection}
     windowTitle={props.windowTitle}
     account={settingsAccount}
     addDevice={openExistingDeviceJoinFlow}
     showNotifications={showNotifications}
     showImport={() => { closeSettings(); store.openImport(); }} />
   ```

   `initialPage` and `initialMachine` initialize a newly mounted settings shell; remount it when opening a new external destination. Within the shell all navigation is local. `pages` can supply existing notification/import/etc. page bodies when the parent is ready to keep those destinations inside the shell.
4. Route the sidebar settings action straight to the full page. Route machine/account entry actions to the corresponding initial page. The sidebar lane owns those entry changes. Keep the status bar outside the settings overlay, as in the current shell.
5. Pass the already-created `WindowTitlePreference` from the shell. Without it the title switch is intentionally disabled. The current compatibility wrapper also accepts this prop, so adding only `windowTitle={props.windowTitle}` to the existing `ChatSettings` call enables it immediately.
6. `SettingsAccount` comes from `EnrollmentDesktop`, built from `VerifiedEnrollment.details` (`src/enrollment/account.ts`): the signed device list (`ClientIdentity.roster()`), a small local profile (sign-in email, recovery confirmation time, names), and actions that exist today: recovery-code test against the signed list, local rename, security code, sign-out. `account-model.ts` maps it to the page and merges live presence (`withLiveState`: relay connection, machine directory). A field with no value is not drawn; there is no placeholder text.
7. `addDevice` should open the existing device-join guidance/approval flow. If it is unavailable, omit it. Never route the button to an unrelated production signup.

No changes are required in `store.ts`, protocol packages, server code, shared kit, or theme. The old `showAccount` compatibility prop remains accepted, but account navigation now stays on the account page; the caller should provide verified metadata and `addDevice` instead.

## Capability boundaries

- Chat values use the existing `Store.preferences` repository and commit-before-apply behavior. Reset restores that repository's defaults. Account defaults remain local to the current account until the existing sync contract is implemented.
- 聊天中的工具调用 has the board's three modes (`toolDisplay`: 全部显示, 隐藏成功的调用, 专注模式; `src/data/toolDisplay.ts`); a saved `showToolCalls: false` reads as 专注模式. 显示执行位置 hides the machine and project line of the composer and the meta line under a reply. 播报 has 仅状态 (finished reply, a run starting, a thread waiting on you), 状态和消息 (also reads the first 500 characters of the finished reply) and 关闭. 播报 is desktop-only for now: nothing on the iPhone reads it, so the iPhone chat page has no 屏幕阅读器 section. 达到用量上限时 (Desktop-Usage-Limit D3, labelled 设置 / 聊天) is the last section of 聊天. 权限 is in the 执行 group only when the host passes `pages.permissions`.
- Unwired composer toggles (`richInput`, `showSkills`) are omitted from the UI until backed by real runtime/editor support.
- Machine runtime version/login/privacy/quota use the verified `Machine.runtimes` report. Unknown inventory stays unknown; an absent runtime is called uninstalled only when a non-null inventory was supplied. Quota values are shown only while their runtime observation remains current.
- Machine page: header, 运行时 and, when the machine reports it and this client can sign the command, 工作区 (automatic cleanup of isolated workspaces, `commandActions.workspaceCleanupSettings`, #315). 重命名, 安装说明, 接单权限 (three selects), 自动接受来自 (one switch per other machine) and 移除这台机器 are drawn as the board has them but disabled: main has no read of a machine's accept policy (discovery carries each source's decision only, with no revision, mode ceiling or project scope), no rename command and no removal command. Their values are a dash, never a default; 已登记 N 个项目 is the real count from the project source.
- 临时目录 (machine page, #586, protocol §5.2.2): drawn only when the machine's inventory has `scratchDirectoryManagement: true` with `scratchThreads: true` and the source has `commandActions.scratch`; there is no board, so it reuses the rows, `•••` menu and 16px dialog. Each row is the thread's own title (`无标题线程` when this client has none), the size (`≥ 1 GB` is a lower bound at the 1 GiB limit, `—` is unverifiable) and a state only when it is not idle (忙碌, 移除中). Removal is in the menu and needs the confirmation that names permanent deletion; `scratch_remove {thread, expiresAt}` is signed only then, with `expiresAt` computed at send time (now + 240 s) and a new command id on every try. A 忙碌 row cannot be removed; a 移除中 row offers 继续移除 (a new signed removal resumes the fence). Failed answers keep the dialog and say what is known: nothing sent, refused, or uncertain (`indeterminate`, no answer or an unreadable reply after signing), where 重试移除 signs a new command. The list is read when the page opens, when the machine comes back or another machine is chosen, and after a removal; while a row is 移除中 it is read again after 4 s, doubling to 60 s, then stops until 刷新. Pure rules: `src/data/scratch.ts`, tested in `tests/client-scratch`.
- Account: email and sign-in method come from the sign-in on this client; the relay is shown by host with its live connection; the recovery code is tested locally and the confirmation time is kept on this device; sign-out discards this client's identity and returns to sign-in. 管理登录方式 opens the in-app 登录方式 page (设置 / 账号与设备 / 登录方式, `LoginMethodsPage.tsx`, board `Desktop-Settings-Login-Methods.png`); it never opens a web page. The button and the page exist only while a host supplies a `loginMethodsPort` (`src/enrollment/login-methods.ts`); the profile header keeps its plain `登录方式：…` summary either way. The account-service endpoints have not landed, so no host supplies a port yet: until they do there is no way to manage sign-in methods in the app (the web page was removed on the user's decision). With a port the page lists what the service reports (email with 更改邮箱 in two OTP steps, passkeys with 添加 and ⋯ 删除, GitHub with 取消关联, 重新生成恢复码) and changes the list only after the service confirmed. At least one passkey or GitHub link must stay (the board's rule, to be confirmed with the account-service lane; the service's `last_method` refusal maps to the same blocked dialog). A new recovery code is generated on the client and staged on the service; it replaces the old one only when 继续 is confirmed. It is drawn only inside its dialog, which holds the window (`ui/modalGuard.ts`: ⌘, and other ways to close or remount settings are ignored) and cannot be dismissed until saved; after a failed confirmation the code stays on screen with a retry and a 离开 that asks first. The groups are cleared best-effort when the dialog closes (strings are immutable: hygiene, not a guarantee). The server must require step-up (fresh sign-in or a code to the current address) for these changes and notify the old address; the board has no current-address step, so the client builds none. 添加通行密钥 is drawn only when `port.canAddPasskey` (this client has no native WebAuthn module).
- 通用 (shortcuts), 外观 (theme, kept on this device), 项目, 运行时, 隐私与加密 and 关于 have no board; they use only the shared rows and data the client has. 运行时 shows one section per machine, built on the machine page's runtime rows.

## Validation

From the repository root, with locked dependencies already restored:

```sh
CARGO_TARGET_DIR=/tmp/bosun-cargo-target nsh check apps/client
CARGO_TARGET_DIR=/tmp/bosun-cargo-target nsh test apps/client/Settings.test.tsx
CARGO_TARGET_DIR=/tmp/bosun-cargo-target nsh test apps/client/ChatSettings.test.tsx
```

`testing/SettingsTestApp.tsx` supplies synthetic account and runtime data only. From `apps/client`, run `CARGO_TARGET_DIR=/tmp/bosun-cargo-target nsh test SettingsScreenshots.test.tsx --target macos`. It opens a 1440 × 1000 native window, navigates all three pages, opens the device menu and removal dialog, cancels it, and captures the lower chat/machine/account controls as well. Eight images are written under `screenshots/settings-*.png`. The shorter height avoids display clipping on this Mac; compare against same-scale crops of the 1440 × 1180 boards. Acquire `/tmp/bosun-ui-appkit.lock` atomically before native captures, write an owner file, and release only the lock acquired by this run. The app's real account enrollment and network path are never used.
