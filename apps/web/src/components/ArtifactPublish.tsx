import React, { useState, useSyncExternalStore } from "react";
import {
  formatBytes, phaseLabel, pressAction, PUBLISH_ACCESS_TEXT, publishFlows, publishSideEffect, stale, totals, versionKey,
  type ArtifactItem, type EarlierSite, type PublishController, type PublishFlow, type PublishPreview, type ThreadId, type WebsitePublishPort,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { Button, CopyButton, Modal, Spinner } from "./kit.tsx";
import "../styles/artifact-publish.css";

/** 发布网站 beside an artifact (`apps/client/src/ui/ArtifactPublish.tsx`): the button, and the dialog that shows each file first. */
export function PublishButton({ port, threadId, item, onOpenSettings }: {
  port: WebsitePublishPort;
  threadId: ThreadId;
  item: ArtifactItem;
  onOpenSettings: () => void;
}) {
  const [open, setOpen] = useState(false);
  // It goes on while this panel or the dialog is closed.
  const controller = publishFlows(port, threadId, item.id);
  const press = () => {
    if (pressAction(controller.flow(), versionKey(item)) === "start") void controller.start(item);
    setOpen(true);
  };
  return (
    <>
      <Button testId="artifact-publish" label="发布网站" variant="tertiary" compact onClick={press} />
      {open && <PublishDialog controller={controller} item={item} onClose={() => setOpen(false)} onOpenSettings={onOpenSettings} />}
    </>
  );
}

function titleOf(flow: PublishFlow): string {
  switch (flow.step) {
    case "publishing": return "正在发布网站";
    case "published": return "网站已发布";
    case "withdrawing": return "正在撤下网站";
    case "withdrawn": return "网站已撤下";
    case "failed": return "发布未完成";
    default: return "发布到 here.now？";
  }
}

function Files({ preview }: { preview: PublishPreview }) {
  const { files, bytes } = totals(preview);
  return (
    <>
      <dl className="publish-facts">
        <dt>目的地</dt><dd data-testid="publish-destination">{preview.destination}</dd>
        <dt>访问范围</dt><dd data-testid="publish-access">{PUBLISH_ACCESS_TEXT}</dd>
        <dt>文件</dt><dd className="tabular" data-testid="publish-files-total">{files} 个文件 · 共 {formatBytes(bytes)}</dd>
      </dl>
      <ul className="publish-files" data-testid="publish-files" tabIndex={0} aria-label="要发布的文件">
        {preview.files.map(file => (
          <li key={file.path}>
            <code className="truncate" title={file.path}>{file.path}</code>
            <span className="tabular">{formatBytes(file.size)}</span>
            <span className="truncate">{file.contentType.split(";")[0]}</span>
          </li>
        ))}
      </ul>
      {preview.skipped.length > 0 && (
        <p className="publish-note" data-testid="publish-skipped">
          {preview.skipped.length} 个文件不会发布（隐藏文件、像密钥的文件或不支持的类型）：{preview.skipped.slice(0, 5).join("、")}{preview.skipped.length > 5 && " 等"}
        </p>
      )}
      <p className="publish-note">{publishSideEffect(preview)}</p>
    </>
  );
}

/** Public pages of other versions in the account of Bosun. Nobody can take them down anywhere else. */
function EarlierSites({ controller, sites }: { controller: PublishController; sites: EarlierSite[] }) {
  const [busy, setBusy] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const withdraw = async (digest: string) => {
    setBusy(digest);
    setProblem(undefined);
    setProblem(await controller.withdrawEarlier(digest));
    setBusy(undefined);
  };
  return (
    <>
      {sites.length > 0 && <p className="publish-note">这个产物以前发布的版本还在网上，在 Bosun 的 here.now 账户里：</p>}
      {sites.map(({ digest, url }) => (
        <div key={digest} className="publish-link" data-testid="publish-earlier">
          <code className="publish-url">{url}</code>
          <Button testId="publish-earlier-withdraw" label="撤下" busyLabel="正在撤下…" variant="tertiary" compact busy={busy === digest} disabled={busy !== undefined} onClick={() => void withdraw(digest)} />
        </div>
      ))}
      {problem && <p className="publish-failure" role="alert" data-testid="publish-earlier-error"><Icon name="alert" size={14} />网站还在。{problem}</p>}
    </>
  );
}

function PublishDialog({ controller, item, onClose, onOpenSettings }: {
  controller: PublishController;
  item: ArtifactItem;
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const flow = useSyncExternalStore(controller.subscribe, controller.flow);
  const outdated = stale(flow, versionKey(item));
  const failure = flow.step === "failed" ? flow : undefined;
  const preview = flow.step === "confirm" || flow.step === "publishing" ? flow.preview : failure?.preview;
  const finish = () => { controller.reset(); onClose(); };
  const settings = () => { finish(); onOpenSettings(); };
  const again = <Button testId="publish-repreview" label="重新预览" variant="primary" onClick={() => void controller.start(item)} />;
  const publish = (testId: string, label: string) => (
    <Button testId={testId} label={label} variant="primary" onClick={() => void controller.confirm(item)} />
  );

  // The safe choice comes first. The focus never starts on 发布.
  const buttons = () => {
    switch (flow.step) {
      case "publishing":
        return <Button testId="publish-hide" label="在后台继续" variant="tertiary" onClick={onClose} />;
      case "withdrawing":
        return <Button testId="publish-hide" label="在后台继续" variant="tertiary" onClick={onClose} />;
      case "withdrawn":
        return <Button testId="publish-done" label="完成" variant="primary" onClick={finish} />;
      case "confirm":
        return <>
          <Button testId="publish-cancel" label="取消" variant="tertiary" onClick={finish} />
          {outdated ? again : publish("publish-confirm", "发布")}
        </>;
      case "published":
        return <>
          {flow.preview.account === "bosun" && <Button testId="publish-withdraw" label="撤下网站" variant="tertiary" onClick={() => void controller.withdraw()} />}
          <Button testId="publish-open" label="在浏览器打开" onClick={() => { window.open(flow.url, "_blank", "noopener,noreferrer"); }} />
          <Button testId="publish-done" label="完成" variant="primary" onClick={finish} />
        </>;
      case "failed":
        return <>
          <Button testId="publish-cancel" label="关闭" variant="tertiary" onClick={finish} />
          {flow.next === "retry" && !outdated && publish("publish-retry", "重试")}
          {(flow.next === "repreview" || (flow.next === "retry" && outdated)) && again}
          {flow.next === "check_site" && flow.preview && (
            <Button testId="publish-clear-unknown" label="我已在 here.now 核对过，没有创建站点" onClick={() => void controller.clearUnknownCreate(item)} />
          )}
          {flow.next === "service" && <>
            <Button testId="publish-open-settings" label="使用自己的密钥" variant="tertiary" onClick={settings} />
            <Button testId="publish-try-again" label="重试" variant="primary" onClick={() => void controller.start(item)} />
          </>}
          {flow.next === "settings" && <Button testId="publish-open-settings" label="打开发布设置" variant="primary" onClick={settings} />}
        </>;
      default:
        return <Button testId="publish-cancel" label="取消" variant="tertiary" onClick={onClose} />;
    }
  };

  return (
    <Modal id="artifact-publish-dialog" title={titleOf(flow)} onClose={flow.step === "publishing" || flow.step === "checking" || flow.step === "withdrawing" ? onClose : finish} footer={buttons}>
      {(flow.step === "checking" || flow.step === "idle") && (
        <p className="publish-state" role="status" data-testid="publish-checking"><Spinner />正在整理要发布的文件…</p>
      )}
      {preview && <Files preview={preview} />}
      {flow.step === "publishing" && (
        <p className="publish-state tabular" role="status" data-testid="publish-phase"><Spinner size={14} />{phaseLabel(flow.progress)}</p>
      )}
      {flow.step === "published" && (
        <>
          <p>{PUBLISH_ACCESS_TEXT}。</p>
          <div className="publish-link">
            <code className="publish-url" data-testid="publish-url">{flow.url}</code>
            <CopyButton testId="publish-copy" text={flow.url} label="复制链接" />
          </div>
          <p className="publish-note" data-testid="publish-removal">{flow.preview.account === "bosun"
            ? "网站在 Bosun 的 here.now 账户里。撤下后链接立即失效，再次发布会得到新地址。"
            : "撤下或删除站点需要在 here.now 上操作。"}</p>
          {flow.problem && <p className="publish-failure" role="alert" data-testid="publish-withdraw-error"><Icon name="alert" size={14} />网站还在。{flow.problem}</p>}
        </>
      )}
      {(flow.step === "confirm" || flow.step === "published") && flow.preview.earlier && (
        <EarlierSites controller={controller} sites={flow.preview.earlier} />
      )}
      {flow.step === "withdrawing" && <p className="publish-state" role="status"><Spinner size={14} />正在撤下网站…</p>}
      {flow.step === "withdrawn" && <p data-testid="publish-withdrawn">原来的链接不再打开这个网站。产物本身仍在 Bosun 里。</p>}
      {outdated && (
        <p className="publish-stale" data-testid="publish-stale"><Icon name="alert" size={14} />产物已更新，请重新预览并确认要发布的文件。</p>
      )}
      {failure && (
        <p className="publish-failure" role="alert" data-testid="publish-error" data-code={failure.code}><Icon name="alert" size={14} />{failure.message}</p>
      )}
      {failure?.next === "check_site" && failure.preview && <p>如果站点其实已创建，再次发布会创建第二个站点。</p>}
    </Modal>
  );
}
