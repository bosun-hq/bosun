import { token, View } from "nsh";
import type { FishToken } from "../charts/fish/palette";
import { fishColor } from "../charts/fish/style";
import { measured } from "../measure";

export function QuotaTrack(props: { id: string; token: FishToken; percent: number; warning: boolean; marker?: number | null }) {
  return (
    <View class="relative h-[7px] w-full rounded-full bg-fill">
      <View ref={measured(`desk:live-quota-fill:${props.id}`)} testID={`quota-fill:${props.id}`}
        class="h-[7px] rounded-full" style={{ backgroundColor: props.warning ? token("warning") : fishColor(props.token), width: `${props.percent}%` }} />
      <If when={props.marker != null}>
        <View ref={measured(`desk:live-quota-pace:${props.id}`)} testID={`quota-pace:${props.id}`} class="absolute h-[15px] w-0.5 rounded-[1px] bg-title"
          style={{ left: `${Math.round((props.marker ?? 0) * 100)}%`, marginLeft: (props.marker ?? 0) >= 0.98 ? -2 : 0, top: -4 }} />
      </If>
    </View>
  );
}
