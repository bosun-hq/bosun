// The demo window with cross-device draft sync switched on (it is off by default), so the media
// thread's draft chips from another device arrive with its snapshot.
import { mount } from "nsh";
import { Desktop } from "../Desktop";
import { chatSettingsRepository } from "../src/data/chatSettings";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

// Only the device-local draft-sync flag is stored; every other setting reads its default.
const chatSettings = chatSettingsRepository({
  async read(_scope, key) { return key === "chat.v1.draftSync" ? true : undefined; },
  async write() {},
}, "demo");

mount(() => (
  <Desktop fixture source={new FakeDataSource()} projectSource={new FakeProjectSource()} chatSettings={chatSettings} />
));
