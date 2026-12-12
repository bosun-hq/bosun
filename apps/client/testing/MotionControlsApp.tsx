import { host, mount, signal, Text, View, type AnimatedValue } from "nsh";
import { glidingHighlight } from "../src/ui/glidingHighlight";
import { Button, Checkbox, CopyButton, IconButton } from "../src/ui/kit";
import { frameOf, measured } from "../src/ui/measure";
import { Segmented, ToggleSwitch } from "../src/ui/mobile/kit";
import { segmentGlide, segmentRail } from "../src/ui/segments";
import { MenuItem, Modal } from "../src/ui/settings/AccountPage";
import { Segments, Toggle } from "../src/ui/settings/parts";
import { Seg, SegGroup } from "../src/ui/usage/UsageBar";

mount(() => {
  if (host.params.menu) {
    const highlight = glidingHighlight();
    const mixed = signal(true);
    const checked = signal(false);
    return <View class="items-start gap-3 p-4">
      <View class="relative w-[184px]" onMouseLeave={highlight.hide}>
        <View class={highlight.class()} style={highlight.style()} />
        <MenuItem highlight={highlight} id="rename" label="重命名" onPress={() => {}} />
        <MenuItem highlight={highlight} id="remove" danger label="移除" onPress={() => {}} />
      </View>
      <Text>{highlight.class()}</Text>
      <Checkbox testID="check" indeterminate={mixed()} checked={checked()} class="flex-row gap-2"
        onChange={e => { checked.set(e.checked); mixed.set(false); }}>
        <Text>{mixed() ? "部分选中" : checked() ? "全部选中" : "未选中"}</Text>
      </Checkbox>
      <CopyButton testID="copy" text="sample" compact />
    </View>;
  }
  const active = signal("a");
  const checked = signal(false);
  const busy = signal(false);
  const modal = signal(false);
  const dirty = signal(false);
  const closes = signal(0);
  const report = signal("");
  const options = [{ value: "a", label: "短" }, { value: "b", label: "更长的选项" }];
  const glide = segmentGlide(7);
  const sample = async () => {
    // Headless layout excludes transforms. Read the actual native values once
    // the animation has settled, then compare the edges with the selected item.
    const style = glide.style();
    const [move, stretch, press] = style.transform as [
      { translateX: AnimatedValue }, { scaleX: AnimatedValue }, { scale: AnimatedValue },
    ];
    const width = Number(style.width);
    const size = (await stretch.scaleX.getValue()) * width;
    const rail = (await frameOf("rail"))!;
    const item = (await frameOf(active()))!;
    const offset = await move.translateX.getValue() + (width - size) / 2;
    const button = (await frameOf("busy"))!;
    report.set("sample:" + JSON.stringify({
      checked: checked(), choice: active(), busy: busy(), width: button.width,
      aligned: Math.abs(offset - item.x + rail.x) < 0.5 && Math.abs(size - item.width) < 0.5,
      height: style.height, visible: style.opacity, scale: await press.scale.getValue(),
    }));
  };
  const measurePanel = async () => {
    const panel = await frameOf("desk:modal:dialog");
    const footer = await frameOf("footer");
    const scroll = await frameOf("desk:modal-scroll:dialog");
    report.set("panel:" + JSON.stringify({ panel, footer, scroll }));
  };
  return <View class="items-start gap-2 p-4">
    <View ref={measured("rail")} class={segmentRail}>
      <View class={glide.thumbClass} style={glide.style()} />
      <Each of={options}>{option => {
        const binding = glide.item(() => active() === option().value);
        return <View {...binding} ref={measured(option().value)} testID={option().value}
          onPress={() => active.set(option().value)} class="h-11 justify-center px-3">
          <Text>{option().label}</Text>
        </View>;
      }}</Each>
    </View>
    <Segments id="settings" label="设置" value={active()} options={options} onChange={active.set} />
    <SegGroup label="用量">
      <Each of={options}>{option =>
        <Seg testID={`usage:${option().value}`} label={option().label} on={active() === option().value}
          onPress={() => active.set(option().value)} />
      }</Each>
    </SegGroup>
    <View class="w-[260px]">
      <Segmented label="范围" testID="touch" items={options.map(o => o.label)} selected={active() === "a" ? 0 : 1}
        onChange={index => active.set(options[index]!.value)} />
    </View>
    <Toggle id="toggle" label="启用" value={checked()} onChange={checked.set} />
    <ToggleSwitch testID="switch" label="启用" checked={checked()} onChange={checked.set} />
    <Button testID="busy" viewRef={measured("busy")} label={busy() ? "等待" : "确认并保存设置"} busy={busy()} onPress={() => busy.set(true)} />
    <IconButton testID="icon" icon="refresh" label="刷新" busy={busy()} onPress={() => busy.set(true)} />
    <Button testID="sample" label="测量" onPress={() => void sample()} />
    <Button testID="open" label="打开" onPress={() => modal.set(true)} />
    <Text>{report()}</Text>
    <Text>{`closes:${closes()}`}</Text>
    <If when={modal()}>
      <Modal id="dialog" title="设置" close={() => { closes.update(n => n + 1); modal.set(false); }}
        dirty={dirty} footer={<Button testID="measure" viewRef={measured("footer")} label="读取位置" onPress={() => void measurePanel()} />}>
        {request => <>
          <Button testID="edit" label="编辑" onPress={() => dirty.set(true)} />
          <Button testID="cancel" label="取消" onPress={request} />
          <Text>{report()}</Text>
          <View class="h-[900px]" />
        </>}
      </Modal>
    </If>
  </View>;
});
