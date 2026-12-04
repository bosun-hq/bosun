// The words of the composer's usage strip (Desktop-Usage-Limit A1–A4), kept out of the UI file so tests can pin them.
import { resetText, runtimeShort, type StripState, untilText, windowLabel, windowShort } from "./limits";

/** The strip's two parts: the bold title and the rest of the line. */
export function stripWords(st: StripState, now: number, queued: number, machine: string): [string, string] {
  if (st.kind === "near") {
    const used = Math.round(st.window.used * 100);
    const { window, lengthMin, resetAt } = st.window;
    const span = window === "weekly" || lengthMin === 10_080 ? "本周"
      : window === "five_hour" || lengthMin === 300 ? "这 5 小时" : windowLabel(window);
    const reset = resetAt === null ? "重置时间未知" : `${resetText(resetAt, now)} 重置`;
    return [`${runtimeShort(st.account.runtime)} ${span}已用 ${used}%`, reset];
  }
  const rt = st.account ? runtimeShort(st.account.runtime) : "运行时";
  const l = st.limit;
  // Words only: the latest reset known to be ahead, while the trusted `resetAt` (which gates the continue) stays null.
  const shown = l.displayResetAt ?? l.resetAt;
  switch (st.kind) {
    case "limited":
      return [
        st.limit.stopped ? "自动继续已停止" : !l.run ? `当前 ${rt} 账号已达用量上限` : `已达到 ${rt} 用量上限`,
        shown === null ? "重置时间未知，不会自动继续"
          // A reset is shown for the words only; the trusted one is unknown, so nothing continues by itself and the line says so.
          : `${resetText(shown, now)} 重置（${untilText(shown - now)}）${l.resetAt === null ? " · 不会自动继续" : ""}`,
      ];
    case "scheduled":
      return [
        `${resetText(l.resetAt, now)} 自动继续`,
        `${queued > 0 ? `先发「继续」，再发排队的 ${queued} 条` : "到点发一条「继续」"} · 由 ${machine} 执行`,
      ];
    case "postponed":
      return [`${windowShort(l.window)}上限仍未重置`, `${resetText(l.resetAt, now)} · 自动继续已顺延`];
    case "ready":
      return l.pauseId ? ["已到预计重置时间", "继续时由机器确认额度"] : [`${rt} 用量已重置`, "可以接着原会话继续"];
  }
}
