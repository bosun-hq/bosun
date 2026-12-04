// Read by labelled-views.test.ts to prove the check finds what it is about; never built.
import { Text, View } from "nsh";
export const asGroup = { role: "group" } as const;
export const bad = () => (
  <View accessibilityLabel="Card" class="gap-2">
    <Text>machine</Text>
  </View>
);
export const pressable = () => (
  <View accessibilityLabel="Card" onPress={() => {}}>
    <Text>project</Text>
  </View>
);
export const one = () => (
  <View accessible accessibilityLabel="Row">
    <View role="button" onPress={() => {}}><Text>ok</Text></View>
  </View>
);
export const other = () => (
  <Card accessibilityLabel="Card">
    <Text>x</Text>
  </Card>
);
export const pressedGroup = () => (
  <View {...asGroup} accessibilityLabel="Card" onPress={() => {}}>
    <Text>machine</Text>
  </View>
);
export const fine = () => (
  <View {...asGroup} accessibilityLabel="Card">
    <Text>machine</Text>
    <View accessible accessibilityLabel="Total 12"><Text>12</Text></View>
    <View role="button" accessibilityLabel="Go" onPress={() => {}}><Text>Go</Text></View>
  </View>
);
