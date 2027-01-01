import React, { useEffect, useLayoutEffect, useState } from "react";
import { FileCode2, FileText, Globe, Image as ImageIcon, RefreshCw, ShieldAlert } from "lucide-react";
import { formatBytes, publishOffered, type ArtifactItem, type BosunDataSource, type ThreadId } from "@bosun/client-core";
import type { ReplyStatus } from "../artifact/bridge.ts";
import { exportArtifact } from "../artifact/export.ts";
import { openArtifactInSafeNewTab } from "../artifact/new-tab.ts";
import { mobileShell } from "../mobile/shell.ts";
import { forgetAnnotations } from "../state/annotations.ts";
import type { ArtifactLoads } from "../state/artifact-loads.ts";
import { forgetKept } from "../state/artifact-storage.ts";
import { AnnotatedFrame } from "./AnnotatedFrame.tsx";
import { ArtifactFrame } from "./ArtifactFrame.tsx";
import { PublishButton } from "./ArtifactPublish.tsx";
import { CodeView } from "./FilePanel.tsx";
import { Icon } from "./Icon.tsx";
import { ActionButton, Bullets, Button, CopyButton, ErrorLine, Modal, Spinner } from "./kit.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { MoreMenu } from "./Menu.tsx";
import { ARTIFACT_KIND_LABEL, artifactIcon } from "./TimelineCards.tsx";
import "../styles/artifact-pane.css";

/** "站点 · v2 · 6 个文件 · 14.5 KB" */
const headline = (item: ArtifactItem) => [
  ARTIFACT_KIND_LABEL[item.artifactKind],
  `v${item.version}`,
  item.artifactKind === "site" && item.files !== undefined && `${item.files} 个文件`,
  item.bytes > 0 && formatBytes(item.bytes),
].filter(Boolean).join(" · ");

const SOURCE_NAME: Partial<Record<ArtifactItem["artifactKind"], string>> = { html: "source.html", markdown: "source.md" };

export function ArtifactKindGlyph({
  kind,
  size = 14,
}: {
  kind: ArtifactItem["artifactKind"];
  size?: number;
}) {
  switch (kind) {
    case "site":
      return <Globe size={size} strokeWidth={1.8} aria-hidden="true" />;
    case "html":
      return <FileCode2 size={size} strokeWidth={1.8} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={size} strokeWidth={1.8} aria-hidden="true" />;
    default:
      return <FileText size={size} strokeWidth={1.8} aria-hidden="true" />;
  }
}

/** One line under the head that says what just happened. */
function Banner({ tone = "plain", testId, dot, children, onClose }: {
  tone?: "plain" | "warning" | "danger";
  testId: string;
  dot?: React.ReactNode;
  children: React.ReactNode;
  onClose?: () => void;
}) {
  return (
    <div className="artifact-banner" data-tone={tone} data-testid={testId} role={tone === "danger" ? "alert" : "status"}>
      {dot}
      <span>{children}</span>
      {onClose && <button type="button" aria-label="关闭提示" title="关闭提示" onClick={onClose}><Icon name="x" size={12} /></button>}
    </div>
  );
}

function DeleteArtifactDialog({ title, onDelete, onClose }: { title: string; onDelete: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const confirm = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await onDelete();
      onClose();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  return (
    <Modal
      id="artifact-delete-dialog" title={`删除产物“${title}”？`} busy={busy} onClose={onClose}
      footer={request => (
        <>
          <Button testId="artifact-delete-cancel" label="取消" variant="tertiary" disabled={busy} onClick={request} />
          <Button testId="artifact-delete-confirm" label="删除产物" busyLabel="正在删除…" variant="danger" busy={busy} onClick={() => void confirm()} />
        </>
      )}
    >
      <Bullets lines={["删除后所有设备都将无法再打开此产物", "此操作无法撤销"]} />
      {failed && <ErrorLine testId="artifact-delete-error">删除失败，请检查网络连接后重试。</ErrorLine>}
    </Modal>
  );
}

const EXTERNAL_FAILED = "无法在系统浏览器打开此产物，请稍后重试。";

export function ArtifactPreviewPane({
  item,
  fallbackTitle,
  theme = "light",
  mobile = false,
  loading: isLoading = false,
  loadError: failure = null,
  loads,
  source,
  threadId,
  onRetryLoad,
  onOpenExternal,
  onOpenPublishSettings,
  onClose,
}: {
  item: ArtifactItem | undefined;
  fallbackTitle?: string;
  theme?: "light" | "dark";
  mobile?: boolean;
  loading?: boolean;
  loadError?: string | null;
  /** With `threadId`: loads the content while the preview is on the screen, in place of the three props around it. */
  loads?: ArtifactLoads | undefined;
  /** With `threadId`: the page can send messages, and the artifact can be saved and deleted. */
  source?: BosunDataSource | undefined;
  threadId?: ThreadId | undefined;
  onRetryLoad?: () => void;
  onOpenExternal?: (artifactId: string) => Promise<void> | void;
  /** Without it there is no 发布网站. */
  onOpenPublishSettings?: (() => void) | undefined;
  onClose: () => void;
}) {
  const [asSource, setAsSource] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [reply, setReply] = useState<ReplyStatus>();
  const [notice, setNotice] = useState<string>();
  const [blocked, setBlocked] = useState<"network" | "page" | "missing">();
  const [saved, setSaved] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const [externalError, setExternalError] = useState<string | null>(null);

  const title = item?.title ?? fallbackTitle ?? "产物预览";
  const isActive = item?.state === "active";
  const website = isActive ? item.website : undefined;
  const html = isActive && item.previewHtml?.trim() ? item.previewHtml : undefined;
  const text = isActive && html === undefined && item.previewText?.trim() ? item.previewText : undefined;
  const kept = threadId && item?.artifactKind === "site" ? source?.artifactSite?.(threadId, item.id) : undefined;
  const site = kept?.version === item?.version ? kept : undefined;
  const sourceName = item && SOURCE_NAME[item.artifactKind];
  const code = sourceName && (html ?? text);
  const canOpenNativeExternal = Boolean(isActive && item && onOpenExternal);
  // The phone app has no tabs. 导出文件 hands the file to other apps there.
  const canOpenTab = !onOpenExternal && !mobileShell() && (html !== undefined || text !== undefined);
  const openLabel = canOpenNativeExternal ? "在系统浏览器打开" : "在新标签打开";

  const load = item && threadId ? loads?.state(threadId, item) : undefined;
  const loading = load?.loading ?? isLoading;
  const loadError = load?.error ?? failure;
  const retry = item && threadId && loads ? () => loads.load(threadId, item.id) : onRetryLoad;
  const bare = isActive && html === undefined && text === undefined;
  // A new version arrives without its content, and a lost connection comes back.
  useLayoutEffect(() => {
    if (bare && !loading && threadId) loads?.show(threadId, item.id);
  }, [bare, loading, loadError, loads?.show, threadId, item?.id, item?.version, load?.recovery]);

  const forget = () => {
    setReply(undefined);
    setNotice(undefined);
    setBlocked(undefined);
    setSaved(undefined);
    setExternalError(null);
  };
  // What is said belongs to the version of the artifact that it happened for.
  useEffect(forget, [item?.id, item?.version, item?.state]);
  useEffect(() => setAsSource(false), [item?.id]);

  const handleOpenExternal = async () => {
    if (!item || !isActive) return;
    if (!onOpenExternal) return void openArtifactInSafeNewTab(item, theme);
    setExternalError(null);
    try {
      await onOpenExternal(item.id);
    } catch (err) {
      // Opening downloads and verifies the content first; say why nothing opened.
      setExternalError(err instanceof Error && err.message ? err.message : EXTERNAL_FAILED);
    }
  };
  const save = async () => {
    setSaved("正在导出…");
    try {
      setSaved((await exportArtifact(source!, item!, site)) ? "已保存导出文件" : undefined);
    } catch {
      setSaved("导出文件失败，请重试");
    }
  };
  const reload = () => {
    forget();
    if (html === undefined && text === undefined) retry?.();
    setReloads(n => n + 1);
  };

  const size = mobile ? 18 : 14;
  const button = `artifact-tool${mobile ? " artifact-tool--touch" : ""}`;
  return (
    <div
      className={`bosun-artifact-pane${mobile ? " bosun-artifact-pane--mobile" : ""}`}
      data-testid={mobile ? "mobile-artifact-pane" : "desktop-artifact-pane"}
      data-artifact-id={item?.id ?? ""}
    >
      <div className={`artifact-head${mobile ? " artifact-head--mobile" : ""}`}>
        {mobile
          ? <button type="button" className={button} data-testid="artifact-mobile-back" aria-label="返回会话" onClick={onClose}><Icon name="chevron-left" size={20} /></button>
          : <Icon name={artifactIcon(item?.artifactKind ?? "html")} size={15} color="var(--description)" />}
        <div className="artifact-head__text" title={title}>
          <b className="truncate" data-testid="artifact-pane-title">{title}</b>
          {item && <small className="truncate tabular" data-testid="artifact-pane-meta">{isActive ? headline(item) : "已删除"}</small>}
        </div>
        <div className="artifact-head__tools">
          {!mobile && source?.websites && threadId && item && onOpenPublishSettings && !website && publishOffered(item) && (
            <PublishButton port={source.websites} threadId={threadId} item={item} onOpenSettings={onOpenPublishSettings} />
          )}
          {code !== undefined && (
            <button
              type="button" className={button} data-testid="artifact-toggle-source" aria-pressed={asSource}
              aria-label={asSource ? "切换为渲染预览" : "查看源码"} title={asSource ? "切换为渲染预览" : "查看源码"}
              onClick={() => setAsSource(!asSource)}
            >
              <Icon name={asSource ? "eye" : "terminal-prompt"} size={size} />
            </button>
          )}
          {isActive && (
            <button type="button" className={button} data-testid="artifact-refresh" aria-label="重新加载产物" title="重新加载产物" onClick={reload}>
              <Icon name="refresh" size={size} />
            </button>
          )}
          {(canOpenNativeExternal || canOpenTab) && (
            <ActionButton className={button} data-testid="artifact-pane-external" aria-label={openLabel} title={openLabel} onClick={handleOpenExternal}>
              <Icon name="external" size={size} />
            </ActionButton>
          )}
          {isActive && source && threadId && (code !== undefined || html !== undefined || text !== undefined || source.deleteArtifact) && (
            <MoreMenu
              label="产物更多操作" testId="artifact-more" className={button} size={mobile ? 18 : 16} width={180}
              items={[
                (html !== undefined || text !== undefined) && { id: "artifact-export", label: "导出文件", icon: "download", onSelect: () => void save() },
                source.deleteArtifact && { id: "artifact-delete", label: "删除产物", icon: "trash", danger: true, onSelect: () => setDeleting(true) },
              ]}
            />
          )}
          {!mobile && (
            <button type="button" className={button} data-testid="artifact-pane-close" aria-label="关闭产物预览" title="关闭产物预览" onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
      </div>

      {website && (
        <div className="artifact-website" data-testid="artifact-website" title="知道链接的人都能打开">
          <Icon name="globe" size={13} />
          <a className="truncate" href={website} target="_blank" rel="noopener noreferrer" data-testid="artifact-website-link">{website.replace(/^https:\/\/|\/$/g, "")}</a>
          <CopyButton text={website} label="复制链接" />
        </div>
      )}
      {reply?.state === "sending" && <Banner testId="artifact-reply-status" dot={<Spinner size={13} />}>正在发送回复至原会话…</Banner>}
      {reply?.state === "sent" && (
        <Banner testId="artifact-reply-status" dot={<i className="artifact-banner__dot" />} onClose={() => setReply(undefined)}>
          {reply.disposition === "queued" ? "回复已加入会话队列" : "回复已送达会话"}
        </Banner>
      )}
      {reply?.state === "error" && (
        <Banner testId="artifact-reply-status" tone="danger" dot={<i className="artifact-banner__dot" />} onClose={() => setReply(undefined)}>{reply.message}</Banner>
      )}
      {notice && <Banner testId="artifact-storage-notice" tone="warning" onClose={() => setNotice(undefined)}>{notice}</Banner>}
      {saved && <Banner testId="artifact-export-notice" onClose={() => setSaved(undefined)}>{saved}</Banner>}
      {blocked && isActive && (
        <Banner testId="artifact-nav-blocked" onClose={() => setBlocked(undefined)}>
          {blocked === "missing" ? "这个链接指向的页面不在产物里。" : blocked === "page" ? "已阻止离开此产物的页面跳转" : `预览不联网，这个产物用到的外部资源没有加载。${canOpenNativeExternal ? "可以在系统浏览器打开查看。" : ""}`}
        </Banner>
      )}
      {externalError && isActive && <Banner testId="artifact-external-error" tone="danger" onClose={() => setExternalError(null)}>{externalError}</Banner>}

      <div className="bosun-artifact-pane__body">
        {!item ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-missing">
            <div className="bosun-artifact-pane__empty-icon">
              <FileText size={20} strokeWidth={1.8} />
            </div>
            <div className="bosun-artifact-pane__empty-title">未找到此产物</div>
            <div className="bosun-artifact-pane__empty-desc">
              请从当前会话时间线或产物列表重新打开。
            </div>
          </div>
        ) : item.state === "deleted" ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-deleted">
            <div className="bosun-artifact-pane__empty-icon">
              <ShieldAlert size={20} strokeWidth={1.8} />
            </div>
            <div className="bosun-artifact-pane__empty-title">此产物已删除</div>
            <div className="bosun-artifact-pane__empty-desc">删除后无法再查看内容。</div>
          </div>
        ) : asSource && code !== undefined ? (
          <div className="artifact-source" data-testid="artifact-source"><CodeView path={sourceName!} text={code} /></div>
        ) : html !== undefined && !mobile && source && threadId ? (
          <AnnotatedFrame
            key={`${threadId}:${item.id}`} item={item} html={html} theme={theme} site={site} source={source} threadId={threadId} reloads={reloads}
            onReply={setReply} onNotice={setNotice} onBlocked={setBlocked}
          />
        ) : html !== undefined ? (
          <div className="bosun-artifact-pane__frame-wrap">
            <ArtifactFrame
              key={`${item.id}:v${item.version}:${reloads}`}
              item={item}
              html={html}
              theme={theme}
              site={site}
              reply={source?.replyArtifact && threadId ? message => source.replyArtifact!(threadId, message) : undefined}
              onReply={setReply}
              onNotice={setNotice}
              onBlocked={setBlocked}
            />
          </div>
        ) : text !== undefined ? (
          <div className="artifact-source" data-testid="artifact-preview-text">
            {item.artifactKind === "markdown"
              ? <div className="artifact-markdown"><MarkdownBody markdown={text} /></div>
              : <CodeView path="artifact.txt" text={text} />}
          </div>
        ) : loading ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-loading">
            <div className="bosun-artifact-pane__empty-icon">
              <RefreshCw size={18} strokeWidth={1.8} className="bosun-spin" />
            </div>
            <div className="bosun-artifact-pane__empty-title">正在加载并校验产物…</div>
            <div className="bosun-artifact-pane__empty-desc">正在解密并验证 SHA-256 完整性。</div>
          </div>
        ) : loadError ? (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-error">
            <div className="bosun-artifact-pane__empty-icon">
              <ShieldAlert size={20} strokeWidth={1.8} />
            </div>
            <div className="bosun-artifact-pane__empty-title">{load?.waiting ? "正在等待连接恢复" : "无法加载产物预览"}</div>
            <div className="bosun-artifact-pane__empty-desc">{load?.waiting ? "未连接中继，连接恢复后会自动加载。" : loadError}</div>
            <div style={{ display: "inline-flex", gap: 8, marginTop: 4 }}>
              {retry && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  data-testid="artifact-preview-retry"
                  onClick={retry}
                >
                  重试
                </button>
              )}
              {canOpenNativeExternal && (
                <ActionButton
                  type="button"
                  className="btn btn--secondary btn--sm"
                  data-testid="artifact-unavailable-external"
                  onClick={handleOpenExternal}
                >
                  <Icon name="external" size={13} />
                  <span>在系统浏览器打开</span>
                </ActionButton>
              )}
            </div>
          </div>
        ) : (
          <div className="bosun-artifact-pane__empty" data-testid="artifact-preview-unavailable">
            <div className="bosun-artifact-pane__empty-icon">
              <ArtifactKindGlyph kind={item.artifactKind} size={20} />
            </div>
            <div className="bosun-artifact-pane__empty-title">暂无可预览内容</div>
            <div className="bosun-artifact-pane__empty-desc">
              {item.artifactKind === "site"
                ? "该多文件站点压缩包暂未生成在线静态预览，可重试或在桌面端外部浏览器查看。"
                : canOpenNativeExternal
                  ? "该产物的正文尚未同步到此预览，可在系统浏览器中打开查看。"
                  : "该产物的正文尚未同步到此客户端，暂无法在此预览。"}
            </div>
            {canOpenNativeExternal && (
              <ActionButton
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid="artifact-unavailable-external"
                onClick={handleOpenExternal}
              >
                <Icon name="external" size={13} />
                <span>在系统浏览器打开</span>
              </ActionButton>
            )}
          </div>
        )}
      </div>
      {deleting && isActive && (
        <DeleteArtifactDialog
          title={item.title}
          onDelete={async () => {
            await source!.deleteArtifact!(threadId!, item.id);
            forgetKept(item.id);
            forgetAnnotations(threadId!, item.id);
          }}
          onClose={() => setDeleting(false)}
        />
      )}
    </div>
  );
}
