import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { openSitePage, type ArtifactItem, type ArtifactReply, type ArtifactReplyReceipt, type ArtifactSite } from "@bosun/client-core";
import type { AnnotationEvent, PageAnchor } from "../artifact/annotation.ts";
import { ArtifactBridge, type ReplyStatus } from "../artifact/bridge.ts";
import { ARTIFACT_SANDBOX, artifactThemeCss, buildArtifactPage } from "../artifact/page.ts";
import { mobileShell } from "../mobile/shell.ts";
import { keep, keptNow, loadKept } from "../state/artifact-storage.ts";

export interface ArtifactFrameEvents {
  onReply(status: ReplyStatus): void;
  onNotice(text: string): void;
  /** `missing`: a link to a page that the artifact does not have. */
  onBlocked(what: "network" | "page" | "missing"): void;
}

/**
 * The policy of the apps for macOS and iOS lets no scripts of others run, and a frame without an address inherits it. They
 * serve an empty page with its own policy, which then gets the artifact's page.
 */
const servesFrame = () => Boolean(window.__BOSUN_DESKTOP_BRIDGE__ || mobileShell());

interface ArtifactFrameProps extends ArtifactFrameEvents {
  item: ArtifactItem;
  html: string;
  theme: "light" | "dark";
  /** The other pages of a site. */
  site?: ArtifactSite | undefined;
  reply?: ((reply: ArtifactReply) => Promise<ArtifactReplyReceipt>) | undefined;
  annotations?: FrameAnnotations | undefined;
}

/** 批注 over the page: what it listens for, and the places it follows. */
export interface FrameAnnotations {
  on: boolean;
  /** Escape in the page is for the app. */
  escape: boolean;
  /** What moves in the page stands still. */
  still?: boolean | undefined;
  /** A new value gives up the drag that goes on: Escape was pressed outside the page. */
  cancelled?: number | undefined;
  anchors: readonly PageAnchor[];
  /** Brings a place into view, once for each new object. */
  reveal?: { id: string } | undefined;
  onEvent(event: AnnotationEvent): void;
  /** The page of a site that shows, once for each new frame. */
  onPage(path: string): void;
}

/** A page that starts over more often than this is caught in a loop. */
const MAX_STARTS = 5;
const START_WINDOW_MS = 60_000;

const newPass = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(36)).join("-");

/** The running page of an HTML artifact or a site, apart from the app. It goes on while the theme changes. */
export function ArtifactFrame(props: ArtifactFrameProps) {
  const [run, setRun] = useState(0);
  const [stopped, setStopped] = useState(false);
  const starts = useRef<number[]>([]);
  const [page, setPage] = useState<{ path: string; html: string; at?: string }>();
  const { site } = props;
  const openPage = async (address: string) => {
    if (!site) return props.onBlocked("page");
    const next = await openSitePage(site.archive, page?.path ?? site.entry, address);
    if (!next) return props.onBlocked("missing");
    const [, at] = address.split("#", 2);
    setPage({ ...next, ...(at && { at: `#${at}` }) });
    setRun(n => n + 1);
  };
  const path = site ? page?.path ?? site.entry : "";
  const { annotations } = props;
  useLayoutEffect(() => annotations?.onPage(path), [path, run]);
  if (stopped) return null;
  const startOver = () => {
    const now = Date.now();
    starts.current = [...starts.current.filter(at => now - at < START_WINDOW_MS), now];
    if (starts.current.length <= MAX_STARTS) return setRun(run + 1);
    setStopped(true);
    props.onNotice("这个产物一直在重新打开自己，已停止运行。点“重新加载”可以再试。");
  };
  return <RunningPage key={run} {...props} {...page} onStartOver={startOver} onOpenPage={address => void openPage(address)} />;
}

function RunningPage({ item, html, at, theme, reply, annotations, onStartOver, onOpenPage, ...events }: ArtifactFrameProps & {
  at?: string; onStartOver: () => void; onOpenPage: (address: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [pass] = useState(newPass);
  const given = useRef(false);
  const write = (kept: Record<string, string>) => buildArtifactPage(html, { theme, kept, hosted: true, pass, ...(at && { at }) });
  const [page, setPage] = useState(() => {
    const kept = keptNow(item.id);
    return kept && write(kept);
  });
  const latest = useRef({ item, reply, theme, events, page, annotations, onStartOver, onOpenPage });
  latest.current = { item, reply, theme, events, page, annotations, onStartOver, onOpenPage };
  const served = servesFrame();

  useEffect(() => {
    if (page !== undefined) return;
    let gone = false;
    void loadKept(item.id).then(kept => { if (!gone) setPage(write(kept)); });
    return () => { gone = true; };
    // The page is written once. A new version of the artifact gets a new frame.
  }, []);

  const post = (message: Record<string, unknown>) => {
    // Its origin has no name to send to.
    frame.current?.contentWindow?.postMessage(message, "*");
  };
  const sendTheme = () => post({ type: "bosun.theme", css: artifactThemeCss(latest.current.theme), colorScheme: latest.current.theme });

  const sendMode = () => {
    const { on = false, escape = false, still = false } = latest.current.annotations ?? {};
    post({ type: "bosun.annotate", on, escape });
    post({ type: "bosun.still", on: still });
  };
  // Only places go to the page. What the person wrote about them does not.
  const sendAnchors = () => post({ type: "bosun.anchors", anchors: latest.current.annotations?.anchors ?? [] });

  useLayoutEffect(() => {
    if (page === undefined) return;
    const bridge = new ArtifactBridge({
      item,
      pass,
      reply: message => latest.current.reply?.(message) ?? Promise.reject(Object.assign(new Error("No way to reply"), { code: "read_only_thread" })),
      post,
      kept: keptNow(item.id) ?? {},
      onKept: values => keep(item.id, values, text => latest.current.events.onNotice(text)),
      onStorageFull: () => latest.current.events.onNotice("产物本地存储已达 5 MiB 上限"),
      onReply: status => latest.current.events.onReply(status),
      onReady: () => {
        sendTheme();
        if (!latest.current.annotations) return;
        sendMode();
        sendAnchors();
      },
      onAnnotation: event => latest.current.annotations?.onEvent(event),
      onBlocked: what => latest.current.events.onBlocked(what),
      onOpenPage: address => latest.current.onOpenPage(address),
      // Only a press opens a site, not the page on its own. A press in the frame counts for the app too.
      onOpenLink: url => {
        if (navigator.userActivation?.isActive === false) return false;
        window.open(url, "_blank", "noopener,noreferrer");
        return true;
      },
    });
    const listen = ({ source, data }: MessageEvent) => {
      if (!source || source !== frame.current?.contentWindow) return;
      if ((data as { type?: unknown } | null)?.type === "bosun.frameReady") {
        // The page may say this too, to read its own text with `pass` in it. So a second time gets a new frame.
        if (given.current) return latest.current.onStartOver();
        given.current = true;
        post({ type: "bosun.page", html: latest.current.page });
      } else bridge.handle(data);
    };
    // Its script tried to take the frame elsewhere. The browser leaves the frame empty then.
    const left = ({ effectiveDirective }: SecurityPolicyViolationEvent) => {
      if (effectiveDirective === "frame-src") latest.current.events.onBlocked("page");
    };
    window.addEventListener("message", listen);
    document.addEventListener("securitypolicyviolation", left);
    return () => {
      window.removeEventListener("message", listen);
      document.removeEventListener("securitypolicyviolation", left);
    };
  }, [page]);

  // The app puts its new colours on the document in an effect of its own, after this one.
  useEffect(() => queueMicrotask(sendTheme), [theme]);

  const { on, escape, still, cancelled, anchors, reveal } = annotations ?? {};
  useEffect(() => { if (on !== undefined) sendMode(); }, [on, escape, still]);
  useEffect(() => { if (cancelled) post({ type: "bosun.annotation.cancel" }); }, [cancelled]);
  useEffect(() => { if (anchors) sendAnchors(); }, [anchors]);
  useEffect(() => { if (reveal) post({ type: "bosun.reveal", id: reveal.id }); }, [reveal]);

  if (page === undefined) return null;
  return (
    <iframe
      ref={frame}
      data-testid="artifact-preview-iframe"
      title={item.title}
      sandbox={ARTIFACT_SANDBOX}
      referrerPolicy="no-referrer"
      {...(served ? { src: "/artifact-frame.html" } : { srcDoc: page })}
      className="bosun-artifact-pane__iframe"
    />
  );
}
