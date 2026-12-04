// Test app for RawLines.test.tsx: the raw-parameters block, with a short request and one of 450 lines whose first lines start with
// spaces and end with a carriage return.
import { mount, View } from "nsh";
import { RawLines } from "../src/ui/RawLines";
import { LONG, SHORT } from "./rawLinesFixture";

mount(() => (
  <View class="flex-1 gap-4 p-4">
    <RawLines testID="short" raw={SHORT} name="原始参数" textClass="font-mono text-xs leading-[18px] text-subtitle" />
    <RawLines testID="long" raw={LONG} name="长请求" textClass="font-mono text-xs leading-[18px] text-subtitle" />
  </View>
));
