import { readLocalHistory, type HistoryJob } from "./history.ts";

self.onmessage = async ({ data }: MessageEvent<HistoryJob>) => {
  try {
    self.postMessage(await readLocalHistory(data));
  } catch {
    self.postMessage(null);
  }
};
