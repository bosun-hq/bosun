// One press of a confirm button of 安装本机服务 (安装本机服务, 连接这台 Mac, 重试, 现在重启, 改用旧版本, 卸载).
//
// The press runs `handler` synchronously and ignores every further press until the promise it returned has settled, so a double
// click reaches the port once. The handler is where a pairing grant is minted (`port.authorizePairing()`), because the grant belongs
// to the one press that made it: a press that does nothing must not have minted one.
//
// Written as a wrapper around a handler so it can be replaced by the shared approval press guard (#944) without touching the
// call sites: the same `(handler) => () => void` shape.
export function guardedPress(handler: () => void | Promise<unknown>, options: { enabled?: () => boolean } = {}): () => void {
  let inFlight = false;
  return () => {
    if (inFlight || options.enabled?.() === false) return;
    inFlight = true;
    let pending: void | Promise<unknown>;
    try { pending = handler(); } catch (error) { inFlight = false; throw error; }
    if (pending && typeof (pending as Promise<unknown>).then === "function") {
      void (pending as Promise<unknown>).then(() => { inFlight = false; }, () => { inFlight = false; });
    } else inFlight = false;
  };
}
