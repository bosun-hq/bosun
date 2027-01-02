const formatter = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** A device can claim any time for itself, also one that no date can hold. */
export const formatTime = (at: number | null | undefined) => at == null || Math.abs(at) > 8.64e15 ? "—" : formatter.format(at);
