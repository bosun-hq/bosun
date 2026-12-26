import { expect, test } from "bun:test";
import { DeviceList, deviceSigner, keyActiveEntry, Keyring } from "./index.ts";
import { account, ACCOUNT_KEY, ACTIVE, AT, fixtureEntries, mac, mini, phone } from "./fixture.ts";
import { AccountSettingsSubscription, sealAccountSetting } from "./account-settings.ts";
import { DEVICE_PROFILE_FIELD, DeviceProfiles, openDeviceProfile, sealDeviceProfile } from "./device-profile.ts";

function setup(keys = true) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const accountKeys = new Keyring(list.account);
  if (keys) accountKeys.add(ACCOUNT_KEY);
  list.append(keyActiveEntry(list, deviceSigner(phone), "k1", AT + ACTIVE));
  return { list, accountKeys };
}
const profile = { name: "小明的 iPhone", platform: "iOS" };

test("a client's name is encrypted, and other clients read it", () => {
  const ctx = setup();
  const row = sealDeviceProfile(ctx, phone, profile, 1, AT);
  expect(row.slot).toBe("slt_6jp7grgfe44vtdk6kxpwxn27zg");
  expect(JSON.stringify(row)).not.toContain("iPhone");
  const profiles = new DeviceProfiles(ctx);
  expect(profiles.next(phone.device, profile)).toEqual({ key: "k1", rev: 1 });
  expect(profiles.receive(row)).toBe(true);
  expect(profiles.receive(row)).toBe(false);
  expect(profiles.get(phone.device)).toEqual(profile);
  expect(profiles.next(phone.device, profile)).toBeNull();

  const renamed = { ...profile, name: "iPhone 2" };
  expect(profiles.next(phone.device, renamed)).toEqual({ key: "k1", rev: 2 });
  expect(profiles.receive(sealDeviceProfile(ctx, phone, renamed, 2, AT))).toBe(true);
  expect(profiles.receive(sealDeviceProfile(ctx, phone, profile, 1, AT + 9))).toBe(false);
  expect(profiles.get(phone.device)).toEqual(renamed);
});

test("a row waits for its account key", () => {
  const ctx = setup(false);
  const profiles = new DeviceProfiles(ctx);
  expect(profiles.receive(sealDeviceProfile(setup(), phone, profile, 1, AT))).toBe(false);
  expect(profiles.next(phone.device, profile)).toBeNull();
  ctx.accountKeys.add(ACCOUNT_KEY);
  expect(profiles.retryWaiting()).toBe(true);
  expect(profiles.get(phone.device)).toEqual(profile);
});

test("a device can only name itself, and unsafe names are refused", () => {
  const ctx = setup();
  const seal = (value: unknown, dev = phone.device, field: string = DEVICE_PROFILE_FIELD) =>
    sealAccountSetting(ctx, phone, { field, value, hlc: { wall: AT, n: 0, dev } }, "k1", ACCOUNT_KEY.secret, 1);
  expect(openDeviceProfile(ctx, seal(profile)).device).toBe(phone.device);
  // A newer client may say more about itself.
  expect(openDeviceProfile(ctx, seal({ ...profile, model: "x" })).profile).toEqual(profile);
  for (const bad of [
    seal(profile, mac.device),
    seal(profile, phone.device, "settings.chat.defaultRuntime"),
    seal({ name: "", platform: "iOS" }),
    seal({ name: " iPhone", platform: "iOS" }),
    seal({ name: "a\u202eb", platform: "iOS" }),
    seal({ name: "a\nb", platform: "iOS" }),
    seal({ name: "机".repeat(86), platform: "iOS" }),
    seal(null),
    { ...seal(profile), author: mac.device },
  ]) {
    expect(() => openDeviceProfile(ctx, bad)).toThrow();
    expect(new DeviceProfiles(ctx).receive(bad)).toBe(false);
  }
  expect(() => sealDeviceProfile(ctx, mini, profile, 1, AT)).toThrow();
});

test("readers of the shared settings pass over names", () => {
  const ctx = setup();
  const settings = new AccountSettingsSubscription(ctx, () => true, () => AT);
  settings.receive({ ...sealDeviceProfile(ctx, phone, profile, 1, AT) });
  settings.receive({ v: 0, t: "accts_end", account: account.account, count: 1, next: "AAAAAAAAAAE", more: false });
  expect(settings.snapshot()?.size).toBe(0);
});
