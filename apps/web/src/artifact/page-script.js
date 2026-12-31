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

  // --- 批注. The person points at a part of the page, and the app draws everything over the frame. Only places leave the page:
  // never what somebody typed into it, and never without `pass`, which the page's own scripts don't have. These listeners come
  // before all others, so a press that points at something does nothing else and does not count as a press.
  const DRAG_PX = 12;
  const SEARCH_MS = 500;
  const TEXT_MAX = 80;
  const SEMANTIC = "button, a[href], input, select, textarea, summary, label, area[href], [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=checkbox], [role=radio], [role=switch], [role=slider]";
  const PRIVATE = "script, style, noscript, template, input, textarea, select, [contenteditable]:not([contenteditable=false])";
  const annotate = { on: false, escape: false, drag: undefined, hovered: undefined, at: undefined, anchors: [], found: new Map(), searched: -Infinity, told: "", frame: 0, style: undefined };
  const tell = (type, more) => send({ type: `bosun.annotation.${type}`, pass, ...more });
  const box = ({ left, top, width, height }) => ({ x: left, y: top, w: width, h: height });
  const unit = value => Math.min(1, Math.max(0, value));

  const words = element => {
    const said = element.getAttribute("aria-label") || element.getAttribute("alt") || element.getAttribute("title") || element.getAttribute("placeholder");
    if (said) return said.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX);
    if (element.matches(PRIVATE)) return "";
    let text = "";
    const walk = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node =>
      node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : node.matches(PRIVATE) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP);
    while (text.length < TEXT_MAX * 2 && walk.nextNode()) text += ` ${walk.currentNode.data}`;
    return text.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX);
  };
  const tagOf = element => element.localName.toLowerCase().slice(0, 40);
  const roleOf = element => {
    const role = element.getAttribute("role");
    if (role) return role.slice(0, 40);
    const tag = tagOf(element);
    if (tag === "input") return /^(?:button|submit|reset)$/.test(element.type) ? "button" : /^(?:checkbox|radio)$/.test(element.type) ? element.type : "textbox";
    return { a: "link", textarea: "textbox", select: "combobox", img: "img", summary: "button", button: "button" }[tag] ?? (/^h[1-6]$/.test(tag) ? "heading" : tag);
  };
  const alone = id => /^[A-Za-z][\w-]*$/.test(id) && document.querySelectorAll(`#${id}`).length === 1;
  const pathOf = element => {
    const steps = [];
    for (let at = element; at && at !== document.documentElement; at = at.parentElement) {
      if (alone(at.id)) { steps.unshift(`#${at.id}`); break; }
      if (at === document.body) { steps.unshift("body"); break; }
      let n = 1;
      for (let before = at.previousElementSibling; before; before = before.previousElementSibling) if (before.localName === at.localName) n++;
      steps.unshift(`${CSS.escape(at.localName)}:nth-of-type(${n})`);
    }
    return steps.join(" > ") || "body";
  };
  const describe = element => ({ path: pathOf(element), tag: tagOf(element), role: roleOf(element), label: words(element) });

  const targetAt = (x, y) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit || hit === document.documentElement) return document.body;
    return hit.closest(SEMANTIC) ?? hit.closest("svg") ?? hit;
  };
  const pickElement = (x, y) => {
    const element = targetAt(x, y);
    const rect = element.getBoundingClientRect();
    const part = (at, start, size) => (size > 0 ? unit((at - start) / size) : 0.5);
    tell("pick", { anchor: { type: "element", ...describe(element), x: part(x, rect.left, rect.width), y: part(y, rect.top, rect.height) }, rect: box(rect) });
  };
  const pickRegion = ({ x, y, w, h }) => {
    // The smallest part of the page that holds all of it.
    let element = document.elementFromPoint(x + w / 2, y + h / 2) ?? document.body;
    element = element.closest("svg") ?? element;
    const holds = r => r.left <= x + 1 && r.top <= y + 1 && r.right >= x + w - 1 && r.bottom >= y + h - 1;
    while (element.parentElement && element !== document.body && !holds(element.getBoundingClientRect())) element = element.parentElement;
    if (element === document.documentElement) element = document.body;
    const rect = element.getBoundingClientRect();
    const [left, top] = [unit((x - rect.left) / rect.width), unit((y - rect.top) / rect.height)];
    const [right, bottom] = [unit((x + w - rect.left) / rect.width), unit((y + h - rect.top) / rect.height)];
    if (!(right > left && bottom > top)) return pickElement(x + w / 2, y + h / 2);
    tell("pick", { anchor: { type: "region", ...describe(element), x: left, y: top, w: right - left, h: bottom - top }, rect: { x, y, w, h } });
  };

  /** The same part again, or nothing: a place that only looks similar is worse than none. */
  const same = (element, { path, tag, role, label }, moved) =>
    tagOf(element) === tag && roleOf(element) === role && ((!moved && (path === "body" || /^#[\w-]+$/.test(path))) || words(element) === label);
  const locate = (anchor, search) => {
    let element = null;
    try { element = document.querySelector(anchor.path); } catch {}
    // The text of a container changes with its content, and a region says more about the place than about the words.
    if (element && (same(element, anchor) || (anchor.type === "region" && tagOf(element) === anchor.tag && roleOf(element) === anchor.role))) return element;
    if (!search || !anchor.label) return undefined;
    const others = [...document.querySelectorAll(CSS.escape(anchor.tag))].slice(0, 2000).filter(other => same(other, anchor, true));
    return others.length === 1 ? others[0] : undefined;
  };
  const visible = (element, x, y) => {
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    for (let at = element.parentElement; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(at);
      if (overflowX === "visible" && overflowY === "visible") continue;
      const r = at.getBoundingClientRect();
      if (x < r.left || y < r.top || x > r.right || y > r.bottom) return false;
    }
    return true;
  };
  const place = () => {
    annotate.frame = 0;
    // The rest of the page is still on its way.
    if (document.readyState === "loading") return;
    const now = clock();
    const search = now - annotate.searched > SEARCH_MS;
    if (search) annotate.searched = now;
    let missing = false;
    const places = annotate.anchors.map(({ id, anchor }) => {
      const element = locate(anchor, search);
      if (element) annotate.found.set(id, element);
      // A search found it elsewhere, and it is still what it was.
      const known = element ?? annotate.found.get(id);
      const target = known?.isConnected && (known === element || same(known, anchor, true)) ? known : undefined;
      if (!target) {
        annotate.found.delete(id);
        missing ||= !search;
        return { id, state: "lost" };
      }
      const r = target.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return { id, state: "hidden" };
      const [x, y] = [r.left + anchor.x * r.width, r.top + anchor.y * r.height];
      const rect = anchor.type === "region" ? { x, y, w: anchor.w * r.width, h: anchor.h * r.height } : box(r);
      return { id, state: visible(target, x, y) ? "shown" : "hidden", x, y, rect };
    });
    if (missing) setTimeout(moved, SEARCH_MS);
    const said = JSON.stringify(places);
    if (said !== annotate.told) tell("places", { places });
    annotate.told = said;
    if (annotate.on && !annotate.drag && annotate.at) hover(annotate.at.x, annotate.at.y);
  };
  const moved = () => {
    if (!annotate.frame && (annotate.anchors.length > 0 || annotate.on)) annotate.frame = requestAnimationFrame(place);
  };
  const hover = (x, y) => {
    const element = targetAt(x, y);
    const rect = box(element.getBoundingClientRect());
    const key = JSON.stringify([tagOf(element), rect]);
    if (key === annotate.hovered) return;
    annotate.hovered = key;
    tell("hover", { rect, role: roleOf(element), label: words(element) });
  };
  const unhover = () => {
    annotate.at = undefined;
    if (annotate.hovered) tell("hover", { rect: null });
    annotate.hovered = undefined;
  };
  const dropDrag = () => {
    if (annotate.drag?.moved) tell("drag", { rect: null });
    annotate.drag = undefined;
  };
  const changes = new MutationObserver(moved);
  const sizes = new ResizeObserver(moved);
  const watch = () => {
    changes.disconnect();
    sizes.disconnect();
    if (annotate.anchors.length === 0 && !annotate.on) return;
    changes.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    sizes.observe(document.documentElement);
    if (document.body) sizes.observe(document.body);
    moved();
  };
  const setAnnotating = on => {
    if (annotate.on === on) return;
    dropDrag();
    unhover();
    annotate.on = on;
    annotate.style?.remove();
    annotate.style = undefined;
    if (on) {
      annotate.style = document.createElement("style");
      annotate.style.textContent = "* { cursor: crosshair !important; -webkit-user-select: none !important; user-select: none !important; }";
      document.head.append(annotate.style);
    }
    watch();
  };
  if (hosted) {
    const take = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    const pointer = {
      pointerdown(event) {
        if (event.button === 0) annotate.drag = { x: event.clientX, y: event.clientY, id: event.pointerId, moved: false };
      },
      pointermove(event) {
        const [x, y] = [event.clientX, event.clientY];
        annotate.at = { x, y };
        const { drag } = annotate;
        if (!drag) return hover(x, y);
        if (!drag.moved && Math.hypot(x - drag.x, y - drag.y) < DRAG_PX) return;
        if (!drag.moved) unhover();
        drag.moved = true;
        drag.rect = span(drag, x, y);
        tell("drag", { rect: drag.rect });
      },
      pointerup(event) {
        const { drag } = annotate;
        if (!drag || event.pointerId !== drag.id) return;
        dropDrag();
        if (!drag.moved) pickElement(event.clientX, event.clientY);
        else pickRegion(span(drag, event.clientX, event.clientY));
      },
      pointercancel: dropDrag,
    };
    const span = (from, x, y) => {
      const [right, bottom] = [Math.min(innerWidth, Math.max(from.x, x)), Math.min(innerHeight, Math.max(from.y, y))];
      const [left, top] = [Math.max(0, Math.min(from.x, x)), Math.max(0, Math.min(from.y, y))];
      return { x: left, y: top, w: right - left, h: bottom - top };
    };
    for (const [type, handle] of Object.entries(pointer)) {
      window.addEventListener(type, event => {
        if (!annotate.on) return;
        take(event);
        if (event.isTrusted) handle(event);
      }, true);
    }
    for (const type of ["mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "touchstart", "touchend", "dragstart", "submit", "mousemove", "mouseover", "mouseout", "pointerover", "pointerout"]) {
      window.addEventListener(type, event => { if (annotate.on) take(event); }, { capture: true, passive: false });
    }
    document.documentElement.addEventListener("pointerleave", () => { if (annotate.on && !annotate.drag) unhover(); });
    for (const type of ["keydown", "keyup"]) {
      window.addEventListener(type, event => {
        if (event.key === "Escape" && (annotate.on || annotate.escape) && !event.isComposing && event.isTrusted) {
          take(event);
          if (type === "keyup") return;
          if (annotate.drag) dropDrag();
          else tell("escape");
        } else if (annotate.on && (event.key === "Enter" || event.key === " ")) take(event);
      }, true);
    }
    for (const type of ["scroll", "transitionend", "animationend", "load"]) window.addEventListener(type, moved, true);
    window.addEventListener("resize", moved);
    document.addEventListener("DOMContentLoaded", watch);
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
    } else if (message?.type === "bosun.annotation.cancel") {
      dropDrag();
    } else if (message?.type === "bosun.annotate") {
      annotate.escape = message.escape === true;
      setAnnotating(message.on === true);
    } else if (message?.type === "bosun.anchors") {
      annotate.anchors = message.anchors;
      annotate.found.clear();
      annotate.searched = -Infinity;
      annotate.told = "";
      watch();
      if (message.anchors.length === 0) tell("places", { places: [] });
    } else if (message?.type === "bosun.reveal") {
      const wanted = annotate.anchors.find(({ id }) => id === message.id);
      const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
      (wanted && (annotate.found.get(wanted.id) ?? locate(wanted.anchor, true)))?.scrollIntoView({ block: "center", inline: "nearest", behavior: calm ? "auto" : "smooth" });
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
