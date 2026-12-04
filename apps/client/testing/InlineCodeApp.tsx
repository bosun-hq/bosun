// Test app for InlineCodeShots.test.tsx: the T3 reference paragraph (inline code chips) in the message component. Fixtures only.
import { mount, View } from "nsh";
import { SafeMarkdown } from "../src/ui/SafeMarkdown";
import { replyMarkdown } from "../src/ui/markdown";

export const MD = "找到了 Honk 的发布工作流。它用 GitHub Actions 和 App Store Connect CLI 签名、打包并上传 TestFlight。Bosun 的 macOS 和 iOS 主应用已共用 `dev.bosun.client`，Live Activity 扩展用 `dev.bosun.client.activity`，我会沿用这两个 ID。";

mount(() => (
  <View class="w-[760px] bg-background p-6">
    <SafeMarkdown markdown={MD} classes={replyMarkdown} />
  </View>
));
