// One voyage from the first run through sign-in. The UI thread drives both the
// drag and its settling animation, so the ship never remounts between stops.
import {
  Animated, announce, createAnimatedValue, Easing, effect, Image, lifecycle, reduceMotion, safeArea, signal,
  Text, token, View, windowSize, type AnimatedNode, type JSX,
} from "nsh";
import mark from "../../../../assets/brand/bosun-mark-on-dark.svg";
import boat from "../../../../assets/onboarding/boat.webp";
import connect from "../../../../assets/onboarding/connect.webp";
import dispatch from "../../../../assets/onboarding/dispatch.webp";
import review from "../../../../assets/onboarding/review.webp";
import steam from "../../../../assets/onboarding/steam.webp";
import usage from "../../../../assets/onboarding/usage.webp";
import water from "../../../../assets/onboarding/water.webp";
import workspace from "../../../../assets/onboarding/workspace.webp";
import { Icon } from "../../kit";
import { HeaderButton } from "../kit";
import { touch } from "../touch";
import { AccountPage, TextButton } from "./parts";

const stops = [
  {
    image: workspace, title: "电脑跑任务，手机看进度",
    detail: "在电脑上打开 Bosun，登录同一账号。\n离开电脑，也能在手机上继续对话。",
  },
  {
    image: dispatch, title: "从手机派发任务",
    detail: "选好电脑、项目和模型，发消息就能开工。\n也可以把子任务分给不同的 Agent。",
  },
  {
    image: review, title: "关键操作，由你确认",
    detail: "收到审批请求时，先检查命令和文件改动，\n再决定批准还是拒绝。",
  },
  {
    image: usage, title: "看看用量花在哪儿",
    detail: "按模型查看费用和 token 用量。\n在「限制」里看剩余额度和重置时间。",
  },
];

const end = stops.length;
const positions = [...stops.keys(), end];
const curve = Easing.bezier(0.32, 0, 0.18, 1);
const range = (node: AnimatedNode, inputRange: number[], outputRange: number[]) =>
  node.interpolate({ inputRange, outputRange, extrapolate: "clamp" });

function Progress(props: { position: AnimatedNode; current: number }) {
  const x = props.position.mul(22);
  return (
    <View accessible accessibilityLabel={`第 ${props.current + 1} 步，共 ${positions.length} 步`}
      class="h-6 w-[100px] justify-center">
      <View class="absolute left-1.5 h-0.5 w-[88px] overflow-hidden bg-fill-strong">
        <View class="h-full w-full bg-title" style={{ transform: [{ translateX: x.sub(88) }] }} />
      </View>
      <Each of={positions}>{i =>
        <View class="absolute h-1.5 w-1.5 rounded-full bg-fill-strong" style={{ left: 3 + 22 * i() }}>
          <View class="h-full w-full rounded-full bg-title" style={{ opacity: range(props.position, [i() - 0.2, i()], [0, 1]) }} />
        </View>
      }</Each>
      <View class="h-3 w-3 rounded-full border-[3px] border-title bg-background" style={{ transform: [{ translateX: x }] }} />
    </View>
  );
}

function Harbor(props: { route: AnimatedNode; dock: AnimatedNode; size: number }) {
  const launch = createAnimatedValue(reduceMotion() ? 1 : 0);
  if (!reduceMotion()) void launch.timing(1, { duration: 740, easing: curve });
  const phase = createAnimatedValue(0);
  effect(() => {
    if (reduceMotion()) { launch.set(1); return; }
    if (lifecycle() !== "active") return;
    const tide = Animated.loop(Animated.timing(phase, { toValue: 1, duration: 3600, easing: "linear" }), { resetBeforeIteration: true });
    void tide.start();
    return () => { tide.stop(); phase.set(0); };
  });
  // Rise and roll a quarter cycle apart. The same clock carries the steam
  // aft, even while the user holds the shoreline halfway between stops.
  const wave = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
  const heave = range(phase, wave, [0, -2.8, -4, -2.8, 0, 2.8, 4, 2.8, 0]);
  const roll = range(phase, wave, [1.5, 1, 0, -1, -1.5, -1, 0, 1, 1.5]);
  const surge = range(props.route.mod(1), [0, 0.22, 0.5, 0.78, 1], [0, 6, 17, 6, 0]);
  const sailing = surge.add(range(launch, [0, 1], [-24, 0]));
  return (
    <View class="absolute items-center justify-center" accessible={false}
      style={{ width: props.size, height: props.size }}>
      <Image src={water} class="absolute h-full w-full" accessible={false} />
      <Each of={stops}>{(stop, i) => {
        const distance = props.route.sub(i());
        const retreat = distance.add(props.dock);
        const opacity = range(distance, [-0.84, -0.2, 0, 0.2, 0.84], [0, 0.93, 1, 0.93, 0]).mul(props.dock.mul(-1).add(1));
        return <Image src={stop().image} class="absolute h-full w-full" accessible={false}
          style={{ opacity, transform: [
            { translateX: retreat.mul(-props.size * 0.24) },
            { translateY: range(retreat, [-1, 0, 1], [18, 0, 18]) },
            { scale: range(retreat, [-1, 0, 1], [0.45, 1, 0.45]) },
          ] }} />;
      }}</Each>
      <Image src={connect} class="absolute h-full w-full" accessible={false}
        style={{ opacity: props.dock, transform: [
          { translateX: range(props.dock, [0, 1], [props.size * 0.24, 0]) },
          { scale: range(props.dock, [0, 1], [0.45, 1]) },
        ] }} />
      <View class="absolute h-full w-full" style={{ transform: [
        { translateX: sailing }, { translateY: heave.sub(surge.mul(0.3)) }, { rotate: reduceMotion() ? 0 : roll.sub(surge.mul(0.16)) },
      ] }}>
        <Image src={boat} class="absolute h-full w-full" accessible={false} />
        <If when={!reduceMotion()}>
          <Each of={[0, 0.33, 0.67]}>{offset => {
            const age = phase.mul(2).add(offset()).mod(1);
            return <Image src={steam} accessible={false} class="absolute" style={{
              left: props.size * 0.26, top: props.size * 0.35, width: props.size * 0.065, height: props.size * 0.065,
              opacity: range(age, [0, 0.16, 0.54, 1], [0, 0.92, 0.74, 0]),
              transform: [
                { translateX: range(age, [0, 0.34, 1], [0, -props.size * 0.035, -props.size * 0.22]) },
                { translateY: age.mul(-props.size * 0.2) }, { scale: age.mul(1.2).add(0.35) },
              ],
            }} />;
          }}</Each>
        </If>
      </View>
    </View>
  );
}

export function FirstRun(props: { remember: () => void; renderForm: () => JSX.Element; busy: boolean; arrivalSize: number }) {
  const step = signal(0);
  const arrived = signal(false);
  const leavingTour = signal(false);
  const last = () => step() === end - 1;
  const height = () => windowSize().height - safeArea().top - safeArea().bottom;
  const size = () => Math.max(132, Math.min(414, windowSize().width - safeArea().left - safeArea().right - 40, height() - 328));
  const gap = () => height() >= 620 ? 20 : 0;
  // The small login illustration is the layout anchor. Expand it down into
  // the reading area, leaving room for the 56pt header and 76pt footer.
  const top = () => Math.max(56, (height() - 196 - gap() - size()) / 2);
  const captionTop = () => top() + size() + gap() + 36;
  const scene = createAnimatedValue(0);
  const drag = createAnimatedValue(0);
  const login = createAnimatedValue(0);
  const delta = range(drag, [-244, 0, 244], [1, 0, -1]);
  const travel = scene.add(delta);
  const route = range(travel, [0, end - 1], [0, end - 1]);
  // Skip can dock from any stop without flying through the intervening pages.
  // Preview only the start of the final approach until release. No hidden
  // sign-in controls or keyboard should appear while reading the last stop.
  const dock = range(login.add(range(travel, [end - 1, end], [0, 0.24])), [0, 1], [0, 1]);
  const track = () => range(dock, [0, 1], [top() + size() + gap() - 8 - props.arrivalSize, 0]);
  const position = route.add(route.mul(-1).add(end).mul(dock));
  const move = (direction: number, skip = false) => {
    const target = Math.max(0, step() + direction);
    const entering = skip || target === end;
    const leaving = arrived();
    const next = entering || leaving ? step() : target;
    const timing = {
      duration: entering || leaving ? 620 : direction === 0 ? 260 : 540,
      easing: curve,
    };
    leavingTour.set(entering && !reduceMotion());
    if (reduceMotion()) {
      drag.set(0);
      scene.set(next);
      login.set(entering ? 1 : 0);
    } else {
      // Both terms settle on the same curve, starting at the finger's exact
      // position even when a gesture interrupts a previous button animation.
      void drag.timing(0, timing);
      void scene.timing(next, timing);
      void login.timing(entering ? 1 : 0, timing).then(({ finished }) => {
        if (finished && entering) leavingTour.set(false);
      });
    }
    if (entering) props.remember();
    arrived.set(entering);
    step.set(next);
    if (entering) announce("登录 Bosun");
    else if (direction || leaving) announce(`第 ${next + 1} 步，共 ${positions.length} 步。${stops[next]!.title}。${stops[next]!.detail}`);
  };

  return (
    <AccountPage testID={arrived() ? "account-signin" : "mobile-onboarding"} center footer={
      <If when={!arrived() || leavingTour()}>
        <View class="w-full max-w-[456px] self-center px-5 pb-4 pt-2" accessibilityElementsHidden={arrived()}
          style={{ pointerEvents: arrived() ? "none" : "auto", opacity: range(dock, [0, 0.35], [1, 0]), transform: [{ translateY: dock.mul(54) }] }}>
          <View testID="intro-next" ref={touch("intro-next")} role="button" accessibilityLabel={last() ? "前往登录" : "继续"}
            onPress={() => move(1)} class="h-[52px] flex-row items-center justify-center gap-2 rounded-full bg-primary active:bg-primary-pressed"
            focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}>
            <Text class="text-base font-semibold text-primary-foreground">{last() ? "前往登录" : "继续"}</Text>
            <Icon name="arrowRight" size={18} color={token("primary-foreground")} />
          </View>
        </View>
      </If>
    }>
      <View class="w-full items-center pt-2" style={{ minHeight: arrived() ? 0 : captionTop() + 116 }}>
        <View class="absolute inset-x-0 top-0 z-10 h-14 flex-row items-center justify-between" style={{ pointerEvents: "box-none" }}>
          <If when={!arrived() && step() === 0} else={
            <HeaderButton icon="chevronLeft" label={arrived() ? "返回介绍" : "上一步"} testID="intro-back"
              onPress={() => move(-1)} disabled={props.busy} />
          }>
            <View class="flex-row items-center gap-2">
              <View class="h-7 w-7 items-center justify-center rounded-lg bg-primary dark:bg-surface-strong">
                <Image src={mark} style={{ width: 22, height: 22 }} />
              </View>
              <Text class="text-lg font-semibold text-title">Bosun</Text>
            </View>
          </If>
          <If when={!arrived()}><TextButton testID="intro-skip" label="跳过" onPress={() => move(0, true)} /></If>
        </View>
        <View class="w-full items-center justify-center" style={{ pointerEvents: "none", height: props.arrivalSize }}>
          <View class="items-center justify-center" style={{ transform: [
            { translateY: range(dock, [0, 1], [top() - 8 + (size() - props.arrivalSize) / 2, 0]) },
            { scale: range(dock, [0, 1], [1, props.arrivalSize / size()]) },
          ] }}>
            <Harbor route={route} dock={dock} size={size()} />
          </View>
        </View>
        <View style={{ transform: [{ translateY: track() }] }}>
          <Progress position={position} current={arrived() ? end : step()} />
        </View>
        <View class="absolute inset-x-0 items-center" accessibilityElementsHidden={arrived()}
          style={{ pointerEvents: "none", top: 8 + props.arrivalSize + 36, opacity: range(dock, [0, 0.44], [1, 0]), transform: [{ translateY: track() }] }}>
          <Each of={stops}>{(stop, i) => {
            const distance = route.sub(i());
            return (
              <View class="absolute w-full max-w-[360px] items-center gap-3" accessibilityElementsHidden={i() !== step()}
                style={{ opacity: range(distance, [-0.5, -0.12, 0.12, 0.5], [0, 1, 1, 0]), transform: [{ translateX: distance.mul(-96) }] }}>
                <Text role="header" class="text-center text-2xl font-semibold leading-8 text-title">{stop().title}</Text>
                <Text class="max-w-[320px] text-center text-[16px] leading-6 text-subtitle">{stop().detail}</Text>
              </View>
            );
          }}</Each>
        </View>
        <If when={arrived()} else={
          <View testID="intro-scene" class="absolute inset-x-0 bottom-0 top-14" pan={reduceMotion() ? undefined : { x: drag }}
            panActivation={{ activeOffsetX: 12, failOffsetY: 12 }}
            onPanEnd={({ cancelled, translation: { x, y } }) => {
              move(cancelled || Math.abs(x) < 46 || Math.abs(x) <= Math.abs(y) ? 0 : x < 0 ? 1 : -1);
            }}>
            <View class="flex-1" testID={`intro-step:${step()}`} />
          </View>
        }>
          <View class="w-full" style={{ opacity: range(dock, [0.44, 0.96], [0, 1]), transform: [{ translateY: track() }] }}>
            {props.renderForm()}
          </View>
        </If>
      </View>
    </AccountPage>
  );
}
