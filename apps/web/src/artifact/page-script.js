// Runs first in the page of an artifact. It has no origin and no network, so what it wants goes to the app as messages.
(() => {
  const { hosted, kept, pass, at } = JSON.parse(document.currentScript.dataset.page);
  // Taken now, because the page can put something else in their place later.
  const app = window.parent;
  const clock = performance.now.bind(performance);
  const send = message => { if (hosted) app.postMessage(message, "*"); };
  const failure = (code, text) => Object.assign(new Error(text), { code });

  // --- localStorage and sessionStorage. A page without an origin has none, so the app keeps them for it.
  const AREA_BYTES = 5 * 1024 * 1024;
  const NAME = "bosun-storage:";
  let stored = { local: kept, session: {} };
  // What it kept survives a reload that it does itself.
  try { if (window.name.startsWith(NAME)) stored = JSON.parse(window.name.slice(NAME.length)); } catch {}
  const area = kind => {
    const values = Object.assign(Object.create(null), stored[kind]);
    stored[kind] = values;
    const changed = (op, key, value) => {
      window.name = NAME + JSON.stringify(stored);
      if (kind === "local") send({ type: "bosun.storageWrite", op, key, value });
    };
    const methods = {
      get length() { return Object.keys(values).length; },
      key: index => Object.keys(values)[index] ?? null,
      getItem: key => values[String(key)] ?? null,
      setItem(key, value) {
        const next = { ...values, [String(key)]: String(value) };
        if (new TextEncoder().encode(JSON.stringify(next)).byteLength > AREA_BYTES) throw new DOMException("Storage quota exceeded", "QuotaExceededError");
        values[String(key)] = String(value);
        changed("set", String(key), String(value));
      },
      removeItem(key) {
        if (!(String(key) in values)) return;
        delete values[String(key)];
        changed("remove", String(key));
      },
      clear() {
        for (const key of Object.keys(values)) delete values[key];
        changed("clear");
      },
    };
    // `localStorage.theme = "dark"` works too.
    return new Proxy(methods, {
      get: (_, key) => (key in methods ? methods[key] : values[key]),
      set: (_, key, value) => { methods.setItem(key, value); return true; },
      has: (_, key) => key in methods || key in values,
      deleteProperty: (_, key) => { methods.removeItem(key); return true; },
      ownKeys: () => Object.keys(values),
      getOwnPropertyDescriptor: (_, key) => (key in values ? { value: values[key], configurable: true, enumerable: true, writable: true } : undefined),
    });
  };
  for (const [name, kind] of [["localStorage", "local"], ["sessionStorage", "session"]]) {
    const shim = area(kind);
    Object.defineProperty(window, name, { configurable: true, enumerable: true, get: () => shim });
  }

  // --- Presses. A message or a site needs one, so that a page can't act on its own when it opens or from a timer. `pass` tells
  // the app that there was one, and the page never sees it. A click doesn't count, because scripts can cause a trusted one.
  const PRESS_MS = 5000;
  const pressed = { reply: -Infinity, link: -Infinity };
  const press = event => {
    if (event.isTrusted) pressed.reply = pressed.link = clock();
  };
  window.addEventListener("pointerup", press, true);
  window.addEventListener("keydown", event => { if (!event.repeat && (event.key === "Enter" || event.key === " ")) press(event); }, true);
  /** The word for the app, once for each press. */
  const spend = what => {
    const fresh = clock() - pressed[what] < PRESS_MS;
    pressed[what] = -Infinity;
    return fresh ? pass : undefined;
  };

  // --- bosun.reply({ text, data }): a message to the conversation.
  const waiting = new Map();
  let last = 0;
  window.bosun = Object.freeze({
    reply: payload => new Promise((resolve, reject) => {
      const input = typeof payload === "string" ? { text: payload } : payload;
      if (!hosted) return reject(failure("unavailable", "Replies work only inside Bosun"));
      if (!input || typeof input !== "object") return reject(failure("invalid", "bosun.reply expects { text?, data? }"));
      const requestId = `rep_${++last}`;
      app.postMessage({ type: "bosun.reply", requestId, text: input.text, data: input.data, pass: spend("reply") }, "*");
      waiting.set(requestId, { resolve, reject });
    }),
  });

  window.addEventListener("message", event => {
    if (event.source !== app || !hosted) return;
    const message = event.data;
    if (message?.type === "bosun.replyResult") {
      const request = waiting.get(message.requestId);
      waiting.delete(message.requestId);
      if (message.ok) request?.resolve({ outcome: "accepted", disposition: message.disposition });
      else request?.reject(failure(message.reason, message.message));
    } else if (message?.type === "bosun.theme") {
      document.getElementById("bosun-theme-vars").textContent = message.css;
      document.documentElement.dataset.bosunTheme = message.colorScheme;
    }
  });

  // --- Links. The frame itself can't go anywhere.
  const web = address => {
    try {
      const { protocol, href } = new URL(address);
      return protocol === "http:" || protocol === "https:" ? href : undefined;
    } catch {
      return undefined;
    }
  };
  // The page's own handlers come first.
  window.addEventListener("click", event => {
    const link = event.target instanceof Element && event.target.closest("a[href], area[href]");
    if (!link || event.defaultPrevented || link.hasAttribute("download")) return;
    const address = link.getAttribute("href").trim();
    if (/^(?:javascript|blob|data):/i.test(address)) return;
    event.preventDefault();
    if (address.startsWith("#")) {
      if (location.hash === address) document.getElementById(decodeURIComponent(address.slice(1)))?.scrollIntoView();
      else location.hash = address;
      return;
    }
    const href = web(address.startsWith("//") ? `https:${address}` : address);
    if (!href && !/^[a-z][a-z\d+.-]*:/i.test(address)) return send({ type: "bosun.openPage", address, pass: spend("link") });
    if (href && !hosted) window.open(href, "_blank", "noopener");
    else send(href ? { type: "bosun.openLink", url: href, pass: spend("link") } : { type: "bosun.blocked", what: "page" });
  });
  if (hosted) {
    window.open = address => {
      const href = web(address);
      if (href) send({ type: "bosun.openLink", url: href, pass: spend("link") });
      return null;
    };
  }
  document.addEventListener("securitypolicyviolation", event => {
    if (web(event.blockedURI)) send({ type: "bosun.blocked", what: "network" });
  });

  if (at) document.addEventListener("DOMContentLoaded", () => { location.hash = at; });

  document.currentScript.remove();
  send({ type: "bosun.ready" });
})();
