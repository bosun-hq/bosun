// Test app for RemoteImage.test.tsx: a reply with Markdown images of every kind (hosts the app may reach, one it may not, http, a
// login in the address, a lookalike host, a data: URL, a relative path, an ftp URL), a switch for "still streaming", and a button
// that unmounts and mounts the reply again (what the virtual list does to a row that leaves the screen). Fixtures only.
import { mount, signal, Text, View } from "nsh";
import { SafeMarkdown } from "../src/ui/SafeMarkdown";

export const MD = [
  "![架构图](https://relay-staging-preview.6ah33l.apps.douni.one/a.png)",
  "![监控截图](http://other.example.org/b.png)",
  "![离线图](https://relay-staging-preview.6ah33l.apps.douni.one/off.png)",
  "![明文图](http://relay-staging-preview.6ah33l.apps.douni.one/plain.png)",
  "![登录图](https://good.example.com@evil.example.net/x.png)",
  "![仿冒图](https://аpple.example.com/x.png)",
  "内嵌：![点](data:image/png;base64,iVBORw0KGgo=)  相对：![本地](./c.png)  其他：![文件](ftp://files.example.net/d.png)",
].join("\n\n");

const streaming = signal(false);
const shown = signal(true);

mount(() => (
  <View class="gap-2 bg-background p-4">
    <View class="flex-row gap-3">
      <View testID="stream" role="button" onPress={() => streaming.update((v) => !v)}><Text>stream</Text></View>
      <View testID="toggle" role="button" onPress={() => shown.update((v) => !v)}><Text>toggle</Text></View>
    </View>
    <If when={shown()}>
      <SafeMarkdown scope="img-1" markdown={MD} streaming={streaming()} selectable classes={{ root: "text-sm text-body" }} />
    </If>
  </View>
));
