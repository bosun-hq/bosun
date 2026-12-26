(saved => {
  const { launch, page, values } = saved;
  const LAUNCH = "bosun.desktop.launch";
  let storage;
  try {
    storage = window.localStorage;
    // After a reload this storage is newer than the file.
    if (storage.getItem(LAUNCH) !== launch) {
      storage.clear();
      for (const [key, value] of Object.entries(values)) storage.setItem(key, value);
      storage.setItem(LAUNCH, launch);
    }
  } catch { return; }

  let sending = false;
  let changed = false;
  const send = async () => {
    changed = true;
    if (sending) return;
    sending = true;
    // One tick, so that several writes in a row go together.
    await Promise.resolve();
    while (changed) {
      changed = false;
      const body = JSON.stringify({ page, values: { ...storage } });
      try {
        await fetch("/api/desktop/page-storage", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Bosun-Desktop-Token": window.__BOSUN_DESKTOP_BRIDGE__.token },
          body,
          // A page that closes still gets a small one through.
          keepalive: body.length < 20000,
        });
      } catch { /* The next change sends everything again. */ }
    }
    sending = false;
  };
  for (const name of ["setItem", "removeItem", "clear"]) {
    const change = Storage.prototype[name];
    Storage.prototype[name] = function (...args) {
      const result = change.apply(this, args);
      if (this === storage) void send();
      return result;
    };
  }
  void send();
})(SAVED);
