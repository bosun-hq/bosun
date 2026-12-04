// Fail-closed plan body renderer shared by desktop & mobile PlanReviewCard and SubtaskCard.
// Never measures a padded outer wrapper as proof that plan text rendered:
// - Markdown is verified directly on the unpadded <TextView> host node (plus parsed-text check),
//   automatically falling back to chunked plain-text <ApprovalCommand> if Markdown renders blank.
// - Plain title and numbered steps are verified through <ApprovalCommand> (real onTextLayout + measure).
import { cleanup, effect, signal, Text, untracked, View, type ViewRef } from "nsh";
import { TextView, type TextViewBlock, type TextViewClasses, type TextViewRef } from "nsh/base";
import { PlainCodeBlock } from "../Code";
import { openMessageLink } from "../links";
import { SafeMarkdown } from "../SafeMarkdown";
import { ApprovalCommand } from "./ApprovalCommand";
import { FALLBACK_WATCHDOG_MS, MEASURE_TIMEOUT_MS, type LayoutRect } from "./commandRender";
import { MIN_PLAN_CONTENT_HEIGHT, planRenderTest, verifyPlanContentRect } from "./planRender";

function blocksHaveText(blocks: readonly TextViewBlock[]): boolean {
  for (const block of blocks) {
    if (block.type === "codeBlock" && block.code.trim().length > 0) return true;
    if (block.type === "blockquote" || block.type === "details") {
      if (blocksHaveText(block.children)) return true;
    } else if (block.type === "list") {
      if (block.items.some((item) => blocksHaveText(item.children))) return true;
    } else if (block.type === "custom") {
      if (block.text?.trim() || (block.children && blocksHaveText(block.children))) return true;
    }
  }
  return false;
}

function markdownHasVisibleText(markdown: string): boolean {
  try {
    const doc = TextView.parse(markdown, { html: false });
    if (!doc.blocks.length) return false;
    return TextView.plainText(doc).trim().length > 0 || blocksHaveText(doc.blocks);
  } catch {
    return false;
  }
}

const measurePlanNode = (
  view: ViewRef | undefined,
  info: { testID?: string; role: "markdown" | "container" },
): Promise<LayoutRect | null> => {
  if (!view) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), MEASURE_TIMEOUT_MS);
    let promise: Promise<LayoutRect | null>;
    try {
      promise = planRenderTest.measure ? planRenderTest.measure({ ...info, view }) : view.measure();
    } catch {
      clearTimeout(timer);
      resolve(null);
      return;
    }
    void promise.then(
      (rect) => { clearTimeout(timer); resolve(rect); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
};

export function VerifiedPlanBody(props: {
  markdown?: string;
  title?: string;
  steps?: readonly string[];
  classes: TextViewClasses;
  mobile?: boolean;
  testID?: string;
  onVerified: (verified: boolean) => void;
}) {
  const hasMarkdown = () => !!(props.markdown?.trim());
  const hasTitle = () => !!(props.title?.trim());
  const stepEntries = () => (props.steps ?? []).map((text, index) => ({ text, index })).filter((s) => s.text.trim().length > 0);
  const hasAnyContent = () => hasMarkdown() || hasTitle() || stepEntries().length > 0;

  const initialMode = (): "markdown" | "fallback" =>
    props.markdown && markdownHasVisibleText(props.markdown) ? "markdown" : "fallback";
  const mdMode = signal<"markdown" | "fallback">(initialMode());
  const mdVerified = signal(false);
  const titleVerified = signal(false);
  const verifiedSteps = signal<ReadonlySet<number>>(new Set());

  let mdGen = 0;
  let mdRef: TextViewRef | undefined;
  let mdContainerRef: ViewRef | undefined;
  let lastWidth: number | null = null;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  const clearWatchdog = () => {
    clearTimeout(watchdog);
    watchdog = undefined;
  };

  const enterFallback = () => {
    clearWatchdog();
    mdGen++;
    mdVerified.set(false);
    if (untracked(mdMode) !== "fallback") mdMode.set("fallback");
  };

  const startWatchdog = (gen: number) => {
    clearWatchdog();
    const delay = planRenderTest.watchdogMs ?? FALLBACK_WATCHDOG_MS;
    watchdog = setTimeout(() => {
      if (gen !== mdGen) return;
      if (untracked(mdMode) === "markdown" && !untracked(mdVerified)) {
        enterFallback();
      }
    }, delay);
  };

  const verifyMarkdown = async (bounds?: { size: { width: number; height: number } }) => {
    if (!hasMarkdown() || untracked(mdMode) !== "markdown") return;
    mdGen++;
    const gen = mdGen;
    mdVerified.set(false);
    startWatchdog(gen);
    if (bounds && (bounds.size.width <= 0 || bounds.size.height < MIN_PLAN_CONTENT_HEIGHT)) {
      return;
    }
    if (!mdRef?.node || !mdContainerRef) {
      await Promise.resolve();
      if (gen !== mdGen || untracked(mdMode) !== "markdown") return;
    }
    const [mdRect, containerRect] = await Promise.all([
      measurePlanNode(mdRef?.node, { testID: props.testID, role: "markdown" }),
      measurePlanNode(mdContainerRef, { testID: props.testID, role: "container" }),
    ]);
    if (gen !== mdGen || untracked(mdMode) !== "markdown") return;
    if (!verifyPlanContentRect(mdRect, containerRect)) {
      enterFallback();
      return;
    }
    clearWatchdog();
    mdVerified.set(true);
  };

  const handleContainerLayout = (bounds: { size: { width: number; height: number } }) => {
    if (!hasMarkdown() || untracked(mdMode) !== "markdown") return;
    const width = bounds.size.width;
    if (lastWidth === null) {
      lastWidth = width;
      if (!untracked(mdVerified) && bounds.size.height >= MIN_PLAN_CONTENT_HEIGHT) {
        void verifyMarkdown();
      }
      return;
    }
    if (Math.abs(width - lastWidth) <= 1) return;
    lastWidth = width;
    void verifyMarkdown();
  };

  // Start watchdog immediately on mount if rendering markdown so a silent blank <TextView> always falls back.
  effect(() => {
    if (hasMarkdown() && mdMode() === "markdown" && !untracked(mdVerified)) {
      startWatchdog(mdGen);
    }
  });

  // Publish aggregate verification state (fail-closed: every present section must be verified).
  effect(() => {
    const ok = hasAnyContent()
      && (!hasMarkdown() || mdVerified())
      && (!hasTitle() || titleVerified())
      && stepEntries().every((entry) => verifiedSteps().has(entry.index));
    props.onVerified(ok);
  });

  cleanup(() => {
    mdGen++;
    clearWatchdog();
    props.onVerified(false);
  });

  const mdFallbackTextClass = () => props.mobile
    ? "select-text text-[15px] leading-[21px] text-body"
    : "select-text text-[13px] leading-5 text-body";
  const titleTextClass = () => props.mobile
    ? "select-text text-[15px] font-semibold leading-[22px] text-title"
    : "select-text text-[13px] font-semibold leading-[21px] text-title";
  const stepTextClass = () => props.mobile
    ? "select-text text-[15px] leading-[22px] text-body"
    : "select-text text-[13px] leading-[21px] text-body";
  const stepNumClass = () => props.mobile
    ? "w-5 text-[15px] leading-[22px] text-description"
    : "w-4 text-[13px] leading-[21px] text-description";

  return (
    <View class="min-w-0">
      <If when={hasMarkdown()}>
        <View
          ref={(ref) => { mdContainerRef = ref ?? undefined; }}
          class="min-w-0"
          onLayout={({ bounds }) => handleContainerLayout(bounds)}
        >
          <If when={mdMode() === "markdown"} else={
            <ApprovalCommand
              text={props.markdown ?? ""}
              testID={props.testID ? `${props.testID}:fallback` : undefined}
              textClass={mdFallbackTextClass()}
              label="计划内容"
              viewportRef={() => mdContainerRef}
              onRendered={(verified) => mdVerified.set(verified !== null && verified === (props.markdown ?? ""))}
            />
          }>
            <SafeMarkdown
              ref={(ref) => { mdRef = ref; }}
              markdown={props.markdown ?? ""}
              selectable
              renderCodeBlock={PlainCodeBlock}
              classes={props.classes}
              onLayout={({ bounds }) => { void verifyMarkdown(bounds); }}
              onLinkPress={({ url }) => openMessageLink(undefined, url)}
            />
          </If>
        </View>
      </If>
      <If when={hasTitle()}>
        <ApprovalCommand
          text={props.title ?? ""}
          testID={props.testID ? `${props.testID}:title` : undefined}
          textClass={titleTextClass()}
          label="计划标题"
          onRendered={(verified) => titleVerified.set(verified !== null && verified === (props.title ?? ""))}
        />
      </If>
      <Each of={props.steps ?? []} key="index">
        {(step, idx) => (
          <View class="flex-row gap-1.5">
            <Text class={stepNumClass()}>{`${idx() + 1}.`}</Text>
            <If when={step().trim()} else={<Text class={`min-w-0 flex-1 ${stepTextClass()}`}>{step()}</Text>}>
              <ApprovalCommand
                text={step()}
                class="min-w-0 flex-1"
                textClass={stepTextClass()}
                label={`计划步骤 ${idx() + 1}`}
                onRendered={(verified) => {
                  const i = idx();
                  const ok = verified !== null && verified === step();
                  verifiedSteps.update((cur) => {
                    if (ok === cur.has(i)) return cur;
                    const next = new Set(cur);
                    if (ok) next.add(i); else next.delete(i);
                    return next;
                  });
                }}
              />
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}
