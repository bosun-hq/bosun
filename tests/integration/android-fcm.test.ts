import { expect, test } from "bun:test";
import type { DataEvent } from "../../apps/client/src/data/types";
import { bindAndroidFcm, setAndroidFcmPreferences, type FcmPushRegistration } from "../../apps/client/src/notify/android-fcm";

test("Android requests FCM only after capability negotiation and clears it in sign-out order", async () => {
  const order: string[] = [];
  const frames: FcmPushRegistration[] = [];
  const nextRegistration = Promise.withResolvers<void>();
  let fcmAvailable = false;
  let event: ((value: DataEvent) => void) | undefined;
  setAndroidFcmPreferences({ notices: true, activity: true, showContent: false, requestPromotion: false });
  const android = bindAndroidFcm({
    source: {
      connection: () => "connected",
      subscribe(listener) { event = listener; return () => { event = undefined; }; },
    },
    supportsFcm: () => fcmAvailable,
    async registerPush(frame) {
      if (frame.t !== "push_register_fcm") throw new Error("Unexpected APNs registration");
      frames.push(frame);
      order.push(frame.token ? "register" : "unregister");
      if (frame.token) nextRegistration.resolve();
      return "registered";
    },
  }, {
    account: "account", deviceId: "device", status: "ready",
    roster: () => [], onChange: () => () => {},
    activityWriters: () => ({}),
    signActivityRegistrationKey: (key, issued) => ({ key, issued, expires: issued + 86_400_000, sig: "proof" }),
  }, async command => {
    order.push(command.command);
    return command.command === "configure" ? { token: "opaque:token", key: "A".repeat(43) } : null;
  }, {
    registered: false,
    async setRegistered(value) { order.push(value ? "remember" : "forget"); },
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(order).toEqual([]);
    fcmAvailable = true;
    event?.({ type: "connection", state: "connected" });
    await nextRegistration.promise;
    await android.signOut();
    expect(order).toEqual(["configure", "remember", "register", "clear", "unregister", "forget"]);
    expect(frames[0]).toMatchObject({ token: "opaque:token", notices: true, activity: { key: "A".repeat(43) } });
    expect(frames[1]).toEqual({ v: 0, t: "push_register_fcm", token: null, notices: false, activity: null });
  } finally {
    android.close();
    setAndroidFcmPreferences({ notices: false, activity: false, showContent: false, requestPromotion: false });
  }
});
