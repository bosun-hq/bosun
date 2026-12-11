import type { App } from "nsh/test";

/** Read the route emitted by the new-thread fixtures once the first send reaches them. */
export async function fixtureProjectRoute(app: App): Promise<unknown> {
  let route: string | undefined;
  await app.waitUntil(() => {
    route = app.texts().find(line => line.startsWith("{") && line.includes('"machineId":'));
    return route !== undefined;
  });
  return JSON.parse(route!);
}
