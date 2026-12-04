// A test-only probe of the iPhone screens: pressing `probe-touch` writes the size of every control that registered itself with
// `touch(testID)` (src/ui/mobile/touch.ts) as one text per control, "touch:<id>=<w>x<h>". The probe is one point wide and out of the
// layout, so it never changes what a screen looks like or takes a press from it.
import { signal, Text, View } from "nsh";
import { framesOf } from "../src/ui/measure";

export function TouchProbe() {
  const report = signal<string[]>([]);
  return (
    <View class="absolute left-0 top-0" style={{ width: 1, height: 1 }}>
      <View testID="probe-touch" onPress={() => void framesOf("touch:").then((frames) =>
        report.set(Object.entries(frames).map(([id, f]) => `touch:${id}=${Math.round(f.width)}x${Math.round(f.height)}`)))}
      style={{ width: 1, height: 1 }} />
      <Each of={report()} key={(line) => line}>{(line) => <Text class="absolute opacity-0">{line()}</Text>}</Each>
    </View>
  );
}
