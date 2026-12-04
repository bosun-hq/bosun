// Test app for Links.test.tsx: a reply with one Markdown link per scheme, handled by the shared message link handler
// (no store: only what is handed to the system is observable here). Fixtures only.
import { mount, View } from "nsh";
import { SafeMarkdown } from "../src/ui/SafeMarkdown";
import { openMessageLink } from "../src/ui/links";

export const LINKS: [label: string, url: string][] = [
  ["https站", "https://example.com/a?b=1#c"],
  ["http站", "http://example.org/x"],
  ["大写HTTPS", "HTTPS://Example.com/Up"],
  ["邮件", "mailto:team@example.com"],
  ["文件", "file:///etc/passwd"],
  ["脚本", "javascript:alert(1)"],
  ["数据", "data:text/html;base64,PGI+eDwvYj4="],
  ["自定义", "vscode://file/Users/x/y.ts"],
  ["协议相对", "//evil.example/x"],
  ["ftp", "ftp://files.example.net/f"],
  ["电话", "tel:+8613800000000"],
  ["子任务", "bosun://thread/t-1/ref/r-1"],
];

mount(() => (
  <View class="w-[600px] bg-background p-4">
    <SafeMarkdown
      markdown={LINKS.map(([label, url]) => `[${label}](${url})`).join("\n\n")}
      classes={{ root: "text-sm text-body" }}
      onLinkPress={({ url }) => openMessageLink(undefined, url)}
    />
  </View>
));
