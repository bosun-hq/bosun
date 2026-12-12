import { createAnimatedValue, mount, signal, Text, View } from "nsh";
import { animateTo, EASE, MOTION, tooltipWarmGroup } from "../src/ui/motion";

mount(() => {
  const value = createAnimatedValue(0);
  const state = signal("ready");
  const interrupted = signal("pending");
  const tip = signal("none");
  const group = tooltipWarmGroup();
  return <View>
    <View testID="go" role="button" onPress={() => {
      state.set("moving");
      const first = animateTo(value, 0.5, MOTION.standard);
      void first.then(({ finished }) => interrupted.set(finished ? "immediate" : "interrupted"));
      void animateTo(value, 1, MOTION.standard, EASE.out).then(({ finished }) => {
        if (finished) state.set("finished");
      });
    }}><Text>{state()}</Text></View>
    <View class="h-4 w-4 bg-fill" style={{ opacity: value }} />
    <Text>{interrupted()}</Text><Text>{tip()}</Text>
    <Each of={["a", "b"]}>{id =>
      <View role="button" testID={id()} onPress={() => group.enter(id(), () => tip.set("tip-" + id()))}>
        <Text>{id()}</Text>
      </View>
    }</Each>
    <View role="button" testID="leave" onPress={() => {
      group.leave("a");
      group.leave("b");
      tip.set("none");
    }}><Text>leave</Text></View>
  </View>;
});
