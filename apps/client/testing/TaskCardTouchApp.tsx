// Test app for TaskCardTouch.test.tsx: the real TaskCard (ui/kit.tsx) twice, with its header and blank-body touch handlers
// counting. One card has an empty body (its middle is the body itself); the other holds a text, a button and a field.
import { mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Badge, Button, TaskCard } from "../src/ui/kit";

mount(() => {
  const blank = signal(0);
  const header = signal(0);
  const card = (name: string, children: () => unknown) => (
    <TaskCard testID={`card:${name}`} bodyTestID={`body:${name}`} ring="neutral" onHeaderTouch={() => header.update((n) => n + 1)}
      onBlankTouch={() => blank.update((n) => n + 1)} header={<Text testID={`title:${name}`} class="text-[13px]">标题</Text>}
      badge={<Badge text="状态" tone="muted" />}>
      {children() as never}
    </TaskCard>
  );
  return (
    <View class="flex-1 gap-4 p-4">
      {card("empty", () => <></>)}
      {card("full", () => (
        <>
          <Text testID="body-text" class="text-sm">一段命令文字</Text>
          <Button testID="body-button" label="批准一次" />
          <Input testID="body-field" placeholder="拒绝并说明" class="h-9 text-sm" />
        </>
      ))}
      <Text testID="count">{`blank:${blank()} header:${header()}`}</Text>
    </View>
  );
});
