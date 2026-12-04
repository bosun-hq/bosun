// What opens over the window from a message: the image viewer, a text file's preview and a chart
// in full screen. Mounted once by the app (rows of the timeline are recycled and keep no state).
import type { Store } from "../../store";
import { ChartFullscreen } from "../charts/ChartBlock";
import { Lightbox } from "./Lightbox";
import { TextPreview } from "./TextPreview";

export function MediaLayer(props: { store: Store }) {
  const s = props.store;
  return (
    <>
      <If when={s.lightbox()}>
        <Lightbox store={s} />
      </If>
      <If when={s.preview()}>
        <TextPreview store={s} />
      </If>
      <If when={s.chartFullscreen()}>
        <ChartFullscreen store={s} />
      </If>
    </>
  );
}
