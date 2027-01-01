import React, { useMemo, useState } from "react";
import {
  CommandRejection, extractRuntimeQuotaGroups, isRuntimeSignedIn, formatResetFull, isVisibleRuntime, RUNTIME_CREDENTIAL_STATEMENT, runtimeBlock, runtimeMeta,
  runtimeSetup, runtimeUpdateRow, updateAgo, updateChecksState, VISIBLE_RUNTIMES, visibleMachineRuntimes,
  type BosunDataSource, type Machine, type RuntimeId, type RuntimeSignIn, type RuntimeSignInCode, type RuntimeSummary,
} from "@bosun/client-core";
import { Bullets, Button, CopyButton, ErrorLine, Field, Modal, Spinner, Toggle } from "../components/kit.tsx";
import { Icon } from "../components/Icon.tsx";
import { RuntimeTile } from "../components/RuntimeLogo.tsx";
import { useStoredState } from "../components/useStoredState.ts";
import { DesktopSegGroup } from "../screens/UsageTab.tsx";
import { MachineTabs, reachable, Row, Section, StateDot, useNow } from "./parts.tsx";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/settings.css";

const WINDOWS: Record<RuntimeSummary["limits"][number]["window"], string> = {
  five_hour: "5 小时额度", weekly: "每周额度", primary: "主要额度", secondary: "次要额度", unknown: "额度",
};
const signedIn = (rt: RuntimeSummary) =>
  rt.apiKeyHost ? `自定义地址 ${rt.apiKeyHost}` : rt.apiKeyAuth ? "API 密钥授权" : rt.login === "logged_in" ? "已登录" : rt.login === "logged_out" ? "未登录" : "登录状态未知";
const openDocs = (url: string) => { window.open(url, "_blank", "noopener,noreferrer"); };

/** 运行时: the agents of one machine, whether each is signed in, and its switch. */
export function RuntimesPage({ source, machine, onSelectMachine, onOpenUsage }: {
  source: BosunDataSource;
  machine: Machine | undefined;
  onSelectMachine: (id: string) => void;
  onOpenUsage?: (() => void) | undefined;
}) {
  const machines = machinesInUse(source);
  return (
    <div className="set-page" data-flush data-testid="settings-runtimes-page">
      <div className="set-intro">
        <p>只有已开启且已登录的运行时，才会出现在首页和模型选择器中。</p>
        {machine && <MachineTabs id="runtime-machine" machines={machines} value={machine.id} onChange={onSelectMachine} />}
      </div>
      {machine ? <>
        <RuntimeRows key={machine.id} source={source} machine={machine} onOpenUsage={onOpenUsage} />
        <div className="set-foot">
          <UpdateChecks key={machine.id} source={source} machine={machine} />
          <p data-testid="settings-runtimes-statement">{RUNTIME_CREDENTIAL_STATEMENT}</p>
        </div>
      </> : <p className="set-empty">还没有机器上报运行时</p>}
    </div>
  );
}

/** When this device last asked each machine to look for its agents. */
const asked = new Map<string, number>();

export function RuntimeRows({ source, machine, onOpenUsage, missingOpen = false }: {
  source: BosunDataSource;
  machine: Machine;
  onOpenUsage?: (() => void) | undefined;
  missingOpen?: boolean;
}) {
  const now = useNow();
  const [open, setOpen] = useState<RuntimeId>();
  const [onlyUpdates, setOnlyUpdates] = useState(false);
  const [showMissing, setShowMissing] = useState(missingOpen);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);

  const rank = (rt: RuntimeSummary) => machine.disabledRuntimes?.includes(rt.id) ? 2 : isRuntimeSignedIn(rt) ? 0 : 1;
  const rows = machine.runtimes.filter(rt => isVisibleRuntime(rt.id))
    .sort((a, b) => rank(a) - rank(b) || runtimeMeta(a.id).rank - runtimeMeta(b.id).rank);
  const missing = VISIBLE_RUNTIMES.filter(meta => !rows.some(rt => rt.id === meta.id));
  const updates = rows.filter(rt => runtimeUpdateRow(rt, now)?.newer);
  const checked = Math.max(asked.get(machine.id) ?? 0, ...rows.map(rt => rt.update?.checkedAt ?? 0));
  const listed = onlyUpdates && updates.length > 0;

  const refresh = async () => {
    setRefreshing(true);
    setFailed(false);
    try {
      await source.refreshRuntimes!(machine.id);
      asked.set(machine.id, Date.now());
    } catch { setFailed(true); }
    finally { setRefreshing(false); }
  };

  return (
    <div className="set-runtimes">
      <div className="set-runtimes__head">
        <h2>已检测运行时<small>{reachable(machine) ? `${visibleMachineRuntimes(machine).length} 个已就绪` : "机器离线"}</small></h2>
        {updates.length > 0 && <Button label={listed ? "返回列表" : "全部更新"} compact onClick={() => setOnlyUpdates(!listed)} />}
        <span>{checked ? `检查时间：${updateAgo(checked, now)}` : "尚无检查时间"}</span>
        {source.refreshRuntimes && (
          <Button testId="settings-refresh-runtimes" label="重新检测" busyLabel="检测中…" busy={refreshing} compact variant="tertiary"
            disabled={!reachable(machine)} onClick={() => refresh()} />
        )}
      </div>
      {failed && <ErrorLine testId="settings-refresh-runtimes-error">重新检测失败，请重试。</ErrorLine>}
      {listed ? (
        <Section title="可用更新">
          {updates.map(rt => (
            <div key={rt.id} className="set-runtime-update"><b>{runtimeMeta(rt.id).label}</b><UpdateLines runtime={rt} now={now} /></div>
          ))}
        </Section>
      ) : <>
        <div className="set-runtimes__list">
          {rows.map(rt => (
            <div key={rt.id} className="set-runtime" data-testid={`settings-runtime-row:${rt.id}`}>
              <RuntimeRow source={source} machine={machine} runtime={rt} now={now} open={open === rt.id}
                onToggle={() => setOpen(open === rt.id ? undefined : rt.id)} />
              {open === rt.id && <RuntimeDetail source={source} machine={machine} runtime={rt} now={now} onOpenUsage={onOpenUsage} inList />}
            </div>
          ))}
          {rows.length === 0 && (
            <p className="set-empty" data-testid="settings-runtimes-none-detected">
              未检测到已安装的运行时。请在这台机器上安装并登录，然后点“重新检测”。
            </p>
          )}
        </div>
        {missing.length > 0 && <div>
          {rows.length > 0 && (
            <button type="button" className="set-fold" data-testid="settings-runtimes-missing" aria-expanded={showMissing}
              onClick={() => setShowMissing(!showMissing)}>
              <Icon name={showMissing ? "chevron-down" : "chevron-right"} size={14} />未安装（{missing.length}）
            </button>
          )}
          {(showMissing || rows.length === 0) && missing.map(({ id, label }) => {
            const { install, docs } = runtimeSetup(id);
            return (
              <div key={id} className="set-missing" data-testid={`settings-runtime-missing:${id}`}>
                <RuntimeTile runtime={label} size={24} />
                <span>{label}</span>
                {install && <CopyButton testId={`runtime-copy-install:${id}`} label="复制安装命令" text={install} />}
                {docs && <DocsLink id={id} url={docs} />}
              </div>
            );
          })}
        </div>}
      </>}
    </div>
  );
}

const DocsLink = ({ id, url }: { id: RuntimeId; url: string }) => (
  <a className="kit-btn kit-btn--tertiary kit-btn--compact" data-testid={`runtime-docs:${id}`} href={url} target="_blank" rel="noopener noreferrer">
    查看厂商说明
  </a>
);

function RuntimeRow({ source, machine, runtime: rt, now, open, onToggle }: {
  source: BosunDataSource; machine: Machine; runtime: RuntimeSummary; now: number; open: boolean; onToggle: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { label } = runtimeMeta(rt.id);
  const off = machine.disabledRuntimes?.includes(rt.id) ?? false;
  const ready = visibleMachineRuntimes(machine).some(row => row.id === rt.id);
  const status = useMemo(() => {
    if (off) return "已停用";
    // What it said last can have changed since.
    if (!reachable(machine)) return `机器离线 · 上次${signedIn(rt)}`;
    const left = extractRuntimeQuotaGroups(machine, rt, now).flatMap(group => group.windows).filter(w => w.remaining !== null);
    const tightest = left.sort((a, b) => a.remaining! - b.remaining!)[0];
    return [signedIn(rt), tightest && `${WINDOWS[tightest.window]} 剩余 ${tightest.percentText}`].filter(Boolean).join(" · ");
  }, [machine, rt, now, off]);
  const save = async (enabled: boolean) => {
    setBusy(true);
    setError(undefined);
    try { await source.setRuntimeEnabled!(machine.id, rt.id, enabled); }
    catch (failure) { setError(failure instanceof Error && failure.message ? failure.message : "未能保存，请重试。"); }
    finally { setBusy(false); }
  };
  return <>
    <div className="set-runtime__line">
      <button type="button" className="set-runtime__open" data-off={off || undefined} aria-expanded={open} onClick={onToggle}
        data-testid={`settings-runtime:${rt.id}`}>
        <RuntimeTile runtime={label} size={32} />
        <span className="set-runtime__text">
          <b>{label}{rt.version && <code>{rt.version}</code>}{runtimeUpdateRow(rt, now)?.newer && <em>可更新</em>}</b>
          <span><i data-tone={off || !reachable(machine) ? "off" : ready ? "ready" : "warn"} />{status}</span>
        </span>
        <span className="set-runtime__more">
          {open ? "收起" : !isRuntimeSignedIn(rt) && runtimeSetup(rt.id).signIn.length ? "登录命令" : "详情"}
        </span>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} color="var(--description)" />
      </button>
      {source.setRuntimeEnabled && (machine.runtimePreferencesRevision !== undefined || source.mode === "demo") && (
        <Toggle testId={`runtime-enabled:${rt.id}`} label={`启用 ${label}`} checked={!off} disabled={busy || !reachable(machine)}
          onChange={enabled => save(enabled)} />
      )}
    </div>
    {error && <ErrorLine>{error}</ErrorLine>}
  </>;
}

/** Everything about one agent: its state and quota, how to sign it in, what it is allowed to do, and its updates. */
export function RuntimeDetail({ source: data, machine, runtime: rt, now, onOpenUsage, inList = false }: {
  source: BosunDataSource; machine: Machine; runtime: RuntimeSummary; now: number; onOpenUsage: (() => void) | undefined;
  /** The row above already names the agent. */
  inList?: boolean;
}) {
  const { label, colorVar, experimental } = runtimeMeta(rt.id);
  const { signIn, settingsSignIn, docs, profile } = runtimeSetup(rt.id);
  const signsIn = Boolean(settingsSignIn && data.signInRuntime && machine.supportsRuntimeSignIn);
  const update = runtimeUpdateRow(rt, now);
  const billing = rt.id === "claude" || rt.id === "codex" ? machine.runtimeBilling?.[rt.id] : undefined;
  const block = runtimeBlock(rt, machine.name);
  const privacy = ([["会话日志上传", rt.privacy?.sessionLogUpload], ["遥测", rt.privacy?.telemetry]] as const)
    .flatMap(([name, on]) => on === undefined ? [] : `${name}${on ? "已开启" : "已关闭"}`).join("，");
  const source = rt.update?.source;
  const action = update?.command ? <CopyButton label="复制更新命令" text={update.command.text} />
    : update?.newer && update.docs && <Button label="更新说明" compact onClick={() => openDocs(update.docs!)} />;
  return (
    <div className="set-runtime-detail" data-in-list={inList || undefined} data-testid={`runtime-detail:${rt.id}`}>
      {inList ? action && <div>{action}</div> : (
        <div className="set-runtime-detail__head">
          <RuntimeTile runtime={label} size={36} />
          <h3>{label}</h3>
          {rt.version && <code>{rt.version}</code>}
          {experimental && <small>实验性</small>}
          {action}
        </div>
      )}
      <Section title="状态">
        <p>{[machine.disabledRuntimes?.includes(rt.id) && "已停用", reachable(machine) ? signedIn(rt) : `机器离线，上次${signedIn(rt)}`, rt.accountCount !== null && !rt.apiKeyAuth && `${rt.accountCount} 个账号`]
          .filter(Boolean).join(" · ")}</p>
        {billing && !signsIn && <small>凭据设置 · {billing.mode === "api_key" ? "API 密钥" : "订阅"}</small>}
        {rt.healthy !== undefined && <small>{rt.healthy ? "可用" : "不可用"}</small>}
        {block && <small data-warn>{block}</small>}
        {extractRuntimeQuotaGroups(machine, rt, now).map(group => {
          const windows = group.windows.filter(w => w.remaining !== null || w.limited);
          return windows.length > 0 && (
            <div key={group.key} className="set-quota">
              {group.label && <b>{group.label}</b>}
              {windows.map(w => (
                <div key={w.window}>
                  <small>
                    {WINDOWS[w.window]} · {w.limited && w.remaining === null ? "已达上限" : `剩余 ${w.percentText}`}
                    {w.notStarted ? " · 未开始" : w.resetAt ? `，${formatResetFull(w.resetAt, now)}` : ""}
                  </small>
                  {w.remaining !== null && (
                    <span className="set-quota__track">
                      <span style={{ width: `${Math.round(w.remaining * 100)}%`,
                        background: w.limited ? "var(--danger)" : w.low ? "var(--warning)" : colorVar }} />
                    </span>
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </Section>
      {signIn.length > 0 && (
        <Section title="登录">
          {signsIn && <SignIn source={data} machine={machine} runtime={rt} />}
          <p>{signsIn ? "也可以" : ""}在「{machine.name}」上运行下面的命令{signsIn ? "登录订阅账号" : ""}，使用运行 Bosun 的同一个系统用户。</p>
          {signIn.map(({ command, note }, i) => (
            <div key={command} className="set-command">
              {note && <small>{note}</small>}
              <div>
                <code>{command}</code>
                <CopyButton inline name={`复制 ${command}`} text={command} {...(i === 0 && { testId: `runtime-copy-signin:${rt.id}` })} />
              </div>
            </div>
          ))}
        </Section>
      )}
      {(privacy || profile) && (
        <Section title="隐私与执行配置">
          {privacy && <p>{privacy}</p>}
          {profile?.(machine.name, rt.relaysQuestions).map(line => <p key={line} data-quiet>{line}</p>)}
        </Section>
      )}
      {(rt.version || rt.update || docs) && (
        <Section title="更新">
          {rt.version && <p>当前版本 {rt.version}</p>}
          {source && source !== "none" && <small>更新源 · {source}</small>}
          <UpdateLines runtime={rt} now={now} />
          {docs && !update?.docs && <DocsLink id={rt.id} url={docs} />}
        </Section>
      )}
      {onOpenUsage && visibleMachineRuntimes(machine).some(row => row.id === rt.id) && (
        <Section title="用量"><Button label="查看用量" compact onClick={onOpenUsage} /></Section>
      )}
    </div>
  );
}

/** As many as a machine takes (§5.19). */
const MAX_MODELS = 16;

/** The models that a server lists. The first one chosen is the default. */
function ModelChoice({ id, listed, chosen, disabled, onChange }: {
  id: string; listed: readonly string[]; chosen: readonly string[]; disabled: boolean; onChange: (chosen: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const wanted = search.trim().toLowerCase();
  const shown = listed.filter(model => model.toLowerCase().includes(wanted));
  const full = chosen.length >= MAX_MODELS;
  return (
    <section className="set-models" data-testid={`runtime-models-listed:${id}`} aria-label="选择模型">
      {listed.length > 10 && <Field id={`runtime-models-search:${id}`} label={`在 ${listed.length} 个模型里搜索`} value={search} onChange={setSearch} onSubmit={() => {}} />}
      <div role="group" aria-label="可用的模型">
        {shown.map(model => {
          const at = chosen.indexOf(model);
          return (
            <label key={model}>
              <input type="checkbox" checked={at >= 0} disabled={disabled || (full && at < 0)}
                onChange={() => onChange(at >= 0 ? chosen.filter(name => name !== model) : [...chosen, model])} />
              <span>{model}</span>
              {at === 0 && <small>默认</small>}
            </label>
          );
        })}
        {shown.length === 0 && <small>没有匹配的模型</small>}
      </div>
      {full && <small>最多选择 {MAX_MODELS} 个模型。</small>}
    </section>
  );
}

const ADDRESSES = [{ id: "official", label: "官方地址" }, { id: "custom", label: "自定义地址" }] as const;

type Result = {
  /** Under which buttons it stands. */
  at: "ways" | "list" | "save";
  tone: "busy" | "ok" | "error";
  title: string;
  detail?: string;
  /** What the server itself answered. */
  quote?: string;
};

/** How the last action goes or went, in the color of its outcome. */
const ResultNote = ({ id, result: { tone, title, detail, quote } }: { id: string; result: Result }) => (
  <div className="set-result" data-tone={tone} data-testid={`runtime-result:${id}`} role={tone === "error" ? "alert" : "status"}>
    {tone === "busy" ? <Spinner size={16} /> : <Icon name={tone === "ok" ? "circle-check" : "error-circle"} size={16} />}
    <div><b>{title}</b>{detail && <span>{detail}</span>}{quote && <span>对方返回：<code>{quote}</code></span>}</div>
  </div>
);

/** What a person may want to know before, but not each time. */
const Facts = ({ title, lines }: { title: string; lines: string[] }) => (
  <details className="set-facts">
    <summary><Icon name="chevron-right" size={14} />{title}</summary>
    <Bullets lines={lines} />
  </details>
);

/** Signs an agent in with an API key, for the vendor or for a server of the person's own, or back in with its subscription. */
function SignIn({ source, machine, runtime: rt }: { source: BosunDataSource; machine: Machine; runtime: RuntimeSummary }) {
  const { variable, key: facts, replaces, custom: customFacts, needs, address: example, back } = runtimeSetup(rt.id).settingsSignIn!;
  const [address, setAddress] = useState<typeof ADDRESSES[number]["id"]>(rt.apiKeyHost ? "custom" : "official");
  const [key, setKey] = useState("");
  const [url, setUrl] = useState("");
  const [models, setModels] = useState("");
  const [path, setPath] = useState("");
  const [listed, setListed] = useState<string[]>();
  const [busy, setBusy] = useState<RuntimeSignIn["method"] | "test" | "list">();
  const [result, setResult] = useState<Result>();
  const [waiting, setWaiting] = useState<RuntimeSignInCode>();
  const [asked, setAsked] = useState<RuntimeSignIn>();
  const { label } = runtimeMeta(rt.id);
  const withKey = rt.apiKeyAuth === true;
  const withPlan = !withKey && rt.login === "logged_in";
  const disabled = busy !== undefined || !reachable(machine);
  const custom = address === "custom";
  const names = [...new Set(models.split(/[\s,，、]+/).filter(Boolean))];
  const typed = key.trim();
  const ready = Boolean(typed && (!custom || (url.trim() && names.length > 0)));
  const ways = [
    ...(rt.apiKeyHost && back.method !== "own" ? [{ method: "own" as const, label: `改回 ${label} 自己的登录` }] : []),
    ...(!withPlan && (withKey || back.method === "chatgpt") ? [back] : []),
  ];
  const lists = Boolean(source.gatewayModels && machine.supportsGatewayModels);
  /** `elsewhere` is for what decides which list is read. */
  const change = (set: (value: string) => void, elsewhere = false) => (value: string) => {
    set(value);
    setResult(undefined);
    if (elsewhere) setListed(undefined);
  };
  const attempt = async (at: Result["at"], title: string, failed: string, action: () => Promise<Omit<Result, "at" | "tone"> | undefined>) => {
    setResult({ at, tone: "busy", title });
    try {
      const done = await action();
      setResult(done && { at, tone: "ok", ...done });
    } catch (failure) {
      setResult({ at, tone: "error", title: failed, detail: failure instanceof Error && failure.message ? failure.message : "请重试。",
        ...(failure instanceof CommandRejection && failure.detail && { quote: failure.detail }) });
    } finally { setBusy(undefined); }
  };
  const list = async () => {
    if (disabled || !typed || !url.trim()) return;
    setBusy("list");
    setListed(undefined);
    await attempt("list", "正在获取模型列表…", "没能获取模型列表", async () => {
      const found = await source.gatewayModels!(machine.id, rt.id, { key: typed, url: url.trim(), ...(path.trim() && { path: path.trim() }) });
      setListed(found);
      return { title: `找到 ${found.length} 个模型`, detail: "在下面勾选要用的模型，第一个选中的是默认模型。" };
    });
  };
  const signIn = async (how: RuntimeSignIn) => {
    const test = how.method === "custom" && how.test === true;
    setBusy(test ? "test" : how.method);
    setWaiting(undefined);
    const back = how.method === "own" || how.method === "chatgpt";
    const [doing, failed] = test ? [`正在用 ${names[0]} 测试连接…`, "连接失败"]
      : how.method === "custom" ? ["正在测试并保存…", "没有保存，登录方式不变"]
      : back ? ["正在切换登录方式…", "没能切换登录方式"] : ["正在验证密钥…", "没有保存，登录方式不变"];
    await attempt(back ? "ways" : "save", doing, failed, async () => {
      const code = await source.signInRuntime!(machine.id, rt.id, how);
      setWaiting(code);
      if (test) return { title: "连接正常", detail: `${names[0]} 已经回复，可以使用这个地址。` };
      setKey("");
      // The code is what to do next.
      if (code) return undefined;
      return how.method === "custom" ? { title: "已保存，正在使用这个地址", detail: "下一条消息开始生效。" }
        : back ? { title: `已改回 ${label} 自己的登录` } : { title: "已保存，正在使用这把密钥", detail: "下一条消息开始生效。" };
    });
  };
  const note = (at: Result["at"]) => result?.at === at && <ResultNote id={rt.id} result={result} />;
  /** Asks first, if the key takes the place of a sign-in that the person's terminal uses too. */
  const useKey = (how: RuntimeSignIn) => {
    if (replaces && (withKey || rt.login !== "logged_out")) setAsked(how);
    else void signIn(how);
  };
  const submit = (test = false) => {
    if (!ready || disabled) return;
    if (!custom) return useKey({ method: "api_key", key: typed });
    void signIn({ method: "custom", key: typed, url: url.trim(), models: names, ...(test && { test: true as const }) });
  };
  const save = () => submit();
  return (
    <div className="set-sign-in" data-testid={`runtime-sign-in:${rt.id}`}>
      <p>{rt.apiKeyHost ? `现在使用自定义地址 ${rt.apiKeyHost}，没有套餐额度。` : withKey ? "现在使用 API 密钥，按用量计费，没有套餐额度。" : withPlan ? "现在使用订阅账号。" : "现在没有登录。"}</p>
      {ways.length > 0 && <div>
        {ways.map(way => (
          <Button key={way.method} testId={`runtime-sign-in-${way.method === back.method ? "plan" : "own"}:${rt.id}`} label={way.label} compact
            busy={busy === way.method} disabled={disabled} onClick={() => signIn({ method: way.method })} />
        ))}
      </div>}
      {note("ways")}
      {waiting && !withPlan && (
        <div className="set-sign-in__code" data-testid={`runtime-sign-in-code:${rt.id}`} role="status">
          <p>打开 OpenAI 的登录页，输入这个代码。15 分钟内有效，完成后这里会自动更新。</p>
          <code>{waiting.code}</code>
          <div>
            <CopyButton label="复制代码" text={waiting.code} />
            <Button label="打开登录页" compact onClick={() => openDocs(waiting.url)} />
          </div>
        </div>
      )}
      <DesktopSegGroup label="密钥用在哪个地址" testId={`runtime-address:${rt.id}`} value={address} options={ADDRESSES}
        onChange={id => { setAddress(id); setResult(undefined); }} />
      {custom && <Field id={`runtime-url:${rt.id}`} label="地址" type="url" value={url} onChange={change(setUrl, true)} onSubmit={save} mono disabled={disabled}
        placeholder={example} />}
      {custom && <small>{needs}</small>}
      <Field id={`runtime-key:${rt.id}`} label={withKey && !custom && !rt.apiKeyHost ? "换成另一把 API 密钥" : "API 密钥"} value={key} onChange={change(setKey, true)} onSubmit={save}
        masked mono disabled={disabled} />
      {custom && lists && <>
        <div className="set-models-from">
          <Field id={`runtime-models-path:${rt.id}`} label="模型列表路径（可以不填）" type="url" value={path} onChange={change(setPath, true)} onSubmit={list} mono
            disabled={disabled} placeholder="/v1/models" />
          <Button testId={`runtime-models-list:${rt.id}`} label="获取模型列表" busyLabel="获取中…" busy={busy === "list"}
            disabled={disabled || !typed || !url.trim()} onClick={list} />
        </div>
        {note("list")}
      </>}
      {custom && <>
        {listed && <ModelChoice id={rt.id} listed={listed} chosen={names} disabled={disabled} onChange={next => change(setModels)(next.join(", "))} />}
        <Field id={`runtime-models:${rt.id}`} label="模型名，用逗号隔开，第一个是默认模型" value={models} onChange={change(setModels)} onSubmit={save} mono disabled={disabled} />
      </>}
      <div>
        <Button testId={`runtime-key-save:${rt.id}`} label={custom ? "使用这个地址" : "用这把密钥登录"} compact variant="primary"
          busy={busy === "api_key" || busy === "custom"} disabled={disabled || !ready} onClick={save} />
        {custom
          ? <Button testId={`runtime-test:${rt.id}`} label="测试连接" busyLabel="测试中…" compact busy={busy === "test"} disabled={disabled || !ready} onClick={() => submit(true)} />
          : <Button testId={`runtime-key-environment:${rt.id}`} label="使用环境变量里的密钥" compact busy={busy === "environment"}
              disabled={disabled} onClick={() => useKey({ method: "environment" })} />}
      </div>
      {note("save")}
      {custom
        ? <Facts key="custom" title="使用自定义地址会有什么变化" lines={[...customFacts, "密钥只发往这个地址，换地址时要重新填写。", "测试和保存时，会用第一个模型发一条很短的消息。", "已有的对话会在下一条消息时开始新的会话。"]} />
        : <Facts key="official" title="使用 API 密钥会有什么变化" lines={[...facts, `环境变量指那台机器上的 ${variable}，点按钮时读取一次。`, "账户是否有余额，要到发出第一条消息时才知道。"]} />}
      {asked && (
        <Modal id="runtime-replace-dialog" title={`替换 ${label} 现在的登录？`} onClose={() => setAsked(undefined)}
          footer={request => <>
            <Button testId="runtime-replace-cancel" label="取消" variant="tertiary" onClick={request} />
            <Button testId="runtime-replace-confirm" label="替换登录" variant="danger-soft" disabled={disabled}
              onClick={() => { setAsked(undefined); void signIn(asked); }} />
          </>}>
          <Bullets lines={[
            `${machine.name} 上的 ${label} 会改用${asked.method === "environment" ? `环境变量 ${variable} 里的` : "这把"} API 密钥，终端里的 ${label} 也一样`,
            withPlan ? "现在的订阅登录会被替换，改回时要重新登录 ChatGPT 账号" : `${label} 自己保存的登录会被替换，不能自动恢复`,
            "替换前会先向 OpenAI 确认密钥可用。密钥不被接受或者连不上时，现在的登录不变",
          ]} />
        </Modal>
      )}
    </div>
  );
}

function UpdateLines({ runtime, now }: { runtime: RuntimeSummary; now: number }) {
  const row = runtimeUpdateRow(runtime, now);
  if (!row) return null;
  return (
    <div className="set-update" data-testid={`runtime-update:${runtime.id}`}>
      <small>{row.status}</small>
      {row.reason && <small>{row.reason}</small>}
      {row.note && <small>{row.note}</small>}
      {row.command && <>
        <code>{row.command.text}</code>
        <small>{row.command.check}</small>
        {row.command.checkNote && <small>{row.command.checkNote}</small>}
        <CopyButton text={row.command.text} />
      </>}
      {row.docs && <DocsLink id={runtime.id} url={row.docs} />}
    </div>
  );
}

/** The switch for looking up new CLI versions, which an offer to turn it on replaces until the user answers it once per machine. */
export function UpdateChecks({ source, machine, phone = false }: { source: BosunDataSource; machine: Machine; phone?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dismissed, setDismissed] = useStoredState(`bosun.runtime-update-suggestion:${machine.id}`, false, value => typeof value === "boolean");
  const state = updateChecksState(machine.runtimeUpdateChecks);
  if (state === "operator_off") return <p>运行时更新检查：已由这台机器的管理员关闭。</p>;
  if (state === "unsupported" || !source.setRuntimeUpdateChecks) return null;
  const dismiss = () => setDismissed(true);
  const change = async (enabled: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      await source.setRuntimeUpdateChecks!(machine.id, enabled);
      if (enabled) dismiss();
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  const disabled = busy || !reachable(machine);
  if (state === "off" && !dismissed) {
    return (
      <div className="set-suggestion" data-testid="runtime-update-suggestion">
        <p>
          {`在 ${machine.name} 上检查 CLI 的新版本吗？这台机器会向公共 npm 源（registry.npmjs.org）和 Homebrew（formulae.brew.sh）查询它装的 CLI，`
            + "每个大约最多每 6 小时一次。对方能看到它的 IP 地址、时间和软件包名称。不会发送其他内容。"}
        </p>
        <div>
          <Button label="开启" compact busy={busy} disabled={disabled} onClick={() => change(true)} />
          <Button label="以后再说" compact variant="tertiary" onClick={dismiss} />
        </div>
        {failed && <ErrorLine>未能保存，请重试。</ErrorLine>}
      </div>
    );
  }
  return <>
    <Row last label="检查运行时更新" detail={phone ? undefined : "向公共 npm 源和 Homebrew 查询这台机器上 CLI 的新版本。"}>
      <Toggle testId="settings-runtime-updates" label="检查运行时更新" checked={state === "on"} disabled={disabled}
        onChange={enabled => change(enabled)} />
    </Row>
    {failed && <ErrorLine>未能保存，请重试。</ErrorLine>}
  </>;
}
