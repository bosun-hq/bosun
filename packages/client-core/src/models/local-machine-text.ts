/** Why this computer could not be connected: what happened, then what to do. */
const LOCAL_MACHINE_ERROR: Readonly<Record<string, readonly [problem: string, fix: string]>> = {
  local_cli_missing: ["应用里缺少运行任务用的程序。", "请重新安装 Bosun，再试一次。"],
  local_app_misplaced: ["Bosun 还没有放进“应用程序”文件夹。", "请退出 Bosun，把它拖进“应用程序”，再从那里打开。"],
  local_service_failed: ["后台服务没能启动。", "请重试。如果系统提示是否允许 Bosun 在后台运行，请选择允许。"],
  local_service_timeout: ["后台服务启动太久，没有回应。", "请稍等片刻再重试，还不行就重启这台电脑。"],
  local_app_refused: ["后台服务没有接受这个应用。", "它可能还是旧版本。请退出并重新打开 Bosun，再试一次。"],
  local_other_account: ["这台电脑已经接入了另一个账号或服务器。", "原来的设置没有改动。请用那个账号登录，或先在那边移除这台电脑。"],
  local_removed: ["这台电脑之前被移出了账号，还没能重新加入。", "请重试。"],
  local_pair_failed: ["后台服务已经启动，但没能加入你的账号。", "请重试。"],
  local_not_online: ["这台电脑已经加入账号，但还没有上线。", "请稍等片刻再重试。"],
  local_in_use: ["这台电脑上的 Bosun 已经在用别的登录。", "请登录原来的账号继续使用。"],
  local_busy: ["后台服务还是旧版本，它正在运行会话或终端，暂时不能更新。", "请等它们结束后再试。"],
  local_leave_failed: ["这台电脑没能退出原来的账号。", "什么都没有改动，请重试。"],
  earlier_sign_in_declined: ["没有读到这台电脑上原来的登录。", "请再试一次，并在系统提示里选择始终允许。"],
  earlier_sign_in_locked: ["这台电脑的钥匙串还锁着。", "请解锁后再试一次。"],
  earlier_sign_in_unusable: ["这台电脑上原来的登录已经不能用于这个账号了。", "请打开一台登录过的设备，或先在本机使用。"],
  earlier_sign_in_expired: ["登录已过期。", "请重新登录。"],
  local_switch_failed: ["这台电脑还没有换过来。", "请重试。"],
  switch_declined: ["没有换账号。", "原来账号的会话副本还在这台电脑上。"],
  account_unreachable: ["连不上 Bosun 服务器。", "请检查网络，再试一次。"],
};

export const LOCAL_MACHINE_ERROR_FALLBACK = "没能接入这台电脑。请重试，还不行就重新打开 Bosun。";

export function localMachineErrorText(code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(LOCAL_MACHINE_ERROR, code) ? LOCAL_MACHINE_ERROR[code]!.join("") : undefined;
}
