// Shared pieces of the PR and issue panel (Desktop-PR-Issue): the live text leaf, avatar, banner, the centred states,
// the skeleton, the status footer and the copy buttons. No data rules here: they live in src/data/pr-panel.ts.
import { cleanup, Clipboard, Scroll, signal, Text, View, type JSX } from "nsh";
import type { GitHubSection } from "@bosun/protocol";
import { sectionNote, type FooterTone, type PanelFooter, type StateCopy, type StatusTone } from "../../data/pr-panel";
import { Clock } from "../Clock";
import type { PrPanelContext } from "./controller";
import { Glyph } from "../glyphs";
import { Button, Dot, Icon, ink, Spinner, type IconName } from "../kit";
import { measured } from "../measure";

/** Text that depends on the clock (an age, a countdown). Only this leaf redraws each second. */
export function Live(props: { read: (now: number) => string | undefined; class?: string; testID?: string }) {
  return <Clock read={props.read} running={() => true} {...(props.class !== undefined && { class: props.class })} {...(props.testID !== undefined && { testID: props.testID })} />;
}

export function Avatar(props: { login: string; size?: number }) {
  const size = () => props.size ?? 20;
  return (
    <View class="shrink-0 items-center justify-center rounded-full bg-primary" style={{ width: size(), height: size() }}>
      <Text class="text-[10px] font-semibold text-primary-foreground">{(props.login[0] ?? "?").toUpperCase()}</Text>
    </View>
  );
}

export const toneInk = (tone: StatusTone) =>
  tone === "danger" ? ink.danger : tone === "warning" ? ink.warningFg : tone === "success" ? ink.successFg : ink.description;
export const toneClass = (tone: StatusTone) =>
  tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning-fg" : tone === "success" ? "text-success-fg" : "text-description";

/** `.note`: a banner with an optional outlined action. `tone` danger is the failing merge reason, warning everything else. */
export function Banner(props: {
  tone: "danger" | "warning";
  icon: JSX.Element;
  text: JSX.Element;
  action?: { label: string; onPress: () => void; testID?: string; leading?: JSX.Element };
  testID?: string;
  class?: string;
}) {
  const danger = () => props.tone === "danger";
  return (
    <View testID={props.testID} class={`flex-row flex-wrap items-center gap-2.5 rounded-xl border px-3.5 py-2.5 ${props.class ?? ""}`}
      classList={{ "border-danger-border bg-danger-bg": danger(), "border-warning-border bg-warning-bg": !danger() }}>
      <View class="shrink-0">{props.icon}</View>
      <View class="min-w-0 flex-1">{props.text}</View>
      <If when={props.action}>
        {(action) => (
          <View role="button" testID={action().testID} accessibilityLabel={action().label} onPress={action().onPress}
            class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-full border px-3 active:opacity-70"
            classList={{ "border-danger-border": danger(), "border-warning-border": !danger() }}>
            {action().leading}
            <Text class="text-[13px] font-medium" classList={{ "text-danger": danger(), "text-warning-fg": !danger() }}>{action().label}</Text>
          </View>
        )}
      </If>
    </View>
  );
}

/** Copies `text`; the label says what happened (复制, 已复制, 复制失败), as the other copy buttons do. */
export function CopyButton(props: { text: string; testID?: string; compact?: boolean; iconOnly?: boolean; label?: string }) {
  const copied = signal(false);
  const failed = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { if (timer !== undefined) clearTimeout(timer); });
  const label = () => (failed() ? "复制失败" : copied() ? "已复制" : props.label ?? "复制");
  const press = () => {
    void Clipboard.writeText(props.text).then(() => {
      failed.set(false);
      copied.set(true);
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => copied.set(false), 1_500);
    }, () => failed.set(true));
  };
  if (props.iconOnly) {
    return (
      <View role="button" testID={props.testID} accessibilityLabel={`${label()} ${props.text}`} onPress={press}
        class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill">
        <If when={copied()} else={<Glyph name="copy" size={12} color={ink.description} />}>
          <Icon name="check" size={12} color={ink.successFg} />
        </If>
      </View>
    );
  }
  return (
    <View role="button" testID={props.testID} accessibilityLabel={label()} onPress={press}
      class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-full bg-fill px-3 active:bg-fill-medium">
      <Glyph name="copy" size={13} color={ink.subtitle} />
      <Text class="text-[13px] font-medium text-title">{label()}</Text>
    </View>
  );
}

/** The board's centred states: gh not logged in, offline with no cache, empty, and the other refusals in the same layout.
 * `read` is the copy at a time: only a rate limit's countdown changes with it. */
export function StateView(props: { read: (now: number) => StateCopy; testID: string; onRetry: () => void; retryDisabled?: boolean }) {
  const copy = () => props.read(Date.now());
  const warn = () => copy().tone === "warning";
  return (
    <Scroll testID={props.testID} class="min-h-0 flex-1" contentClass="grow items-center justify-center gap-2.5 px-6 py-5">
      <View class="h-11 w-11 shrink-0 items-center justify-center rounded-full" classList={{ "bg-warning-bg": warn(), "bg-fill": !warn() }}>
        <Icon name={copy().icon as IconName} size={20} color={warn() ? ink.warningFg : ink.subtitle} />
      </View>
      <Text class="text-center text-base font-medium text-title">{copy().title}</Text>
      <If when={copy().description}>
        <View class="w-full max-w-[420px]">
          <Live testID={`${props.testID}:description`} class="min-w-0 shrink text-center text-[13px] leading-5 text-description" read={(now) => props.read(now || Date.now()).description} />
        </View>
      </If>
      <If when={copy().command}>
        {(command) => (
          <View testID={`${props.testID}:command`} class="w-full max-w-[420px] flex-row items-center gap-2 rounded-[10px] border border-border bg-fill-weak py-1.5 pl-3 pr-1.5">
            <View class="shrink-0"><Icon name="terminalPrompt" size={14} color={ink.description} /></View>
            <Text class="min-w-0 flex-1 select-text font-mono text-[13px] text-title">{`在该机器上运行 ${command()}`}</Text>
            <CopyButton text={command()} testID="pr-copy-command" />
          </View>
        )}
      </If>
      <If when={copy().retry}>
        <View class="pt-0.5">
          <Button testID="pr-retry" label="重试" variant="primary" disabled={props.retryDisabled}
            leading={<Icon name="refresh" size={14} color={ink.onPrimary} />} onPress={props.onRetry} />
        </View>
      </If>
    </Scroll>
  );
}

/** `.sk`: flat blocks where the board lays out the header and the description. */
export function Skeleton() {
  const bar = (w: string, h: string) => <View class={`rounded-lg bg-fill ${w} ${h}`} />;
  return (
    <View testID="pr-skeleton" accessibilityLabel="正在读取" class="min-h-0 flex-1">
      <View class="gap-2.5 px-5 pb-3.5 pt-3">
        {bar("w-[180px]", "h-3.5")}
        {bar("w-[70%]", "h-[22px]")}
        {bar("w-[46%]", "h-3.5")}
      </View>
      <View class="gap-3 px-5 pt-1.5">
        {bar("w-full", "h-3.5")}
        {bar("w-[92%]", "h-3.5")}
        {bar("w-[78%]", "h-3.5")}
        <View class="pt-1.5">{bar("w-full", "h-14")}</View>
        {bar("w-[60%]", "h-3.5")}
      </View>
    </View>
  );
}

const footerDot: Record<Exclude<FooterTone, "spin">, string> = { ok: "bg-success", bad: "bg-danger", off: "bg-helper" };

/** `.pfoot`: a 34px status line: where the data comes from and how fresh it is, with 刷新 on the right. */
export function Footer(props: { read: (now: number) => PanelFooter; onRefresh: () => void }) {
  // The tone and the button come from the state; only the text moves with the clock.
  const probe = () => props.read(Date.now());
  return (
    <View testID="pr-footer" class="min-h-[34px] flex-row items-center gap-2 border-t border-hairline bg-fill-weak px-3.5 py-1">
      <If when={probe().tone === "spin"} else={<Dot color={footerDot[probe().tone as Exclude<FooterTone, "spin">]} size={7} />}>
        <View class="shrink-0"><Spinner size={12} /></View>
      </If>
      <Live testID="pr-footer-text" class="min-w-0 shrink truncate text-xs text-description" read={(now) => props.read(now || Date.now()).text} />
      <View class="flex-1" />
      <If when={probe().refresh}>
        <View ref={measured("desk:pr-refresh")} role="button" testID="pr-refresh" accessibilityLabel="刷新" onPress={props.onRefresh}
          class="h-6 shrink-0 flex-row items-center gap-1.5 rounded-full px-2 hover:bg-fill-weak active:bg-fill">
          <Glyph name="refresh" size={13} color={ink.subtitle} />
          <Text class="text-[13px] font-medium text-subtitle">刷新</Text>
        </View>
      </If>
    </View>
  );
}

/** What a view shows for a section that has no rows to draw yet, or whose last read failed: the read in progress, a failed read
 * with a retry, or, when nothing can be read now (the machine is offline, or a refresh failed), that this part was never
 * cached. A loaded section draws its rows and, if its next page failed, the retry. */
export function SectionState(props: { ctx: PrPanelContext; section: GitHubSection; testID: string }) {
  const view = () => props.ctx.section(props.section);
  const note = () => sectionNote(view(), { read: props.ctx.canRead(), refreshing: props.ctx.refreshing() });
  return (
    <>
      <If when={view().error}>
        <View testID={`${props.testID}:error`} class="flex-row flex-wrap items-center gap-2 py-2">
          <Text class="min-w-0 shrink text-[13px] text-description">无法读取这部分</Text>
          <View role="button" testID={`${props.testID}:retry`} accessibilityLabel="重试" onPress={() => void props.ctx.retry(props.section)}
            class="h-7 shrink-0 items-center justify-center rounded-full bg-fill px-3 active:bg-fill-medium">
            <Text class="text-[13px] font-medium text-title">重试</Text>
          </View>
        </View>
      </If>
      <If when={note() === "uncached"}>
        <Text testID={`${props.testID}:uncached`} class="py-2 text-[13px] text-description">现在读不到，也没有缓存这部分</Text>
      </If>
      <If when={note() === "loading"}>
        <View testID={`${props.testID}:loading`} class="gap-3 py-2">
          <View class="h-3.5 w-full rounded-lg bg-fill" />
          <View class="h-3.5 w-[84%] rounded-lg bg-fill" />
          <View class="h-3.5 w-[62%] rounded-lg bg-fill" />
        </View>
      </If>
    </>
  );
}
