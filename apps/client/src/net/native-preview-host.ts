import { previewHost } from "bosun/preview-host";
import type { HostRequest, HostResponse, LoopbackHost } from "../data/preview-bridge";

/** Local IPC only. This does not certify the WebView renderer boundary. */
export const nativePreviewHost: LoopbackHost = {
  async listen(handler) {
    const { id, origin } = await previewHost.start() as { id: number; origin: string };
    const pending = new Set<AbortController>();
    let stopped = false;
    const close = () => {
      if (stopped) return;
      stopped = true;
      for (const controller of pending) controller.abort();
      pending.clear();
      previewHost.stop(id);
    };

    const serve = async ({ req, ...request }: HostRequest & { req: number }) => {
      const controller = new AbortController();
      pending.add(controller);
      void previewHost.disconnected(id, req).then(() => controller.abort(), () => controller.abort());
      try {
        const result: HostResponse = await handler({ ...request, signal: controller.signal });
        if (!controller.signal.aborted && !stopped) {
          await previewHost.respond(id, req, result.status, result.headers.map(([name, value]) => [name, value]), result.body);
        }
      } catch {
        controller.abort();
      } finally {
        pending.delete(controller);
      }
    };

    const run = async () => {
      while (!stopped) {
        const request = await previewHost.next(id) as (HostRequest & { req: number }) | null;
        if (!request || stopped) break;
        void serve(request);
      }
    };
    void run().finally(close).catch(() => {});
    return { origin, close };
  },
};

export function nativePreviewHostAvailable(): boolean { return previewHost.available(); }
