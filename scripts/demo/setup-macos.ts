import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeviceId } from "@bosun/identity";

export function demoCheckout(home: string): string {
  const checkout = join(realpathSync(home), "Desktop", "Bosun-demo", "demo-project");
  if (realpathSync(checkout) !== checkout) throw new Error("演示项目须位于 ~/Desktop/Bosun-demo/demo-project，目录不能通过符号链接重定向");
  return checkout;
}

if (import.meta.main) {
  const [bosun = "bosun", client, ...extra] = process.argv.slice(2);
  if (process.platform !== "darwin" || extra.length || (client !== undefined && !isDeviceId(client))) {
    console.error("用法（macOS）：bun scripts/demo/setup-macos.ts [bosun 路径] [客户端设备 ID]");
    process.exit(2);
  }
  const project = "prj_demo-project";
  const checkout = demoCheckout(homedir());
  const register = Bun.spawn([bosun, "project", "add", "--id", project, "--", checkout], { stdout: "inherit", stderr: "inherit" });
  const status = await register.exited;
  if (status !== 0) process.exit(status);
  const grant = Bun.spawn([bosun, "terminal", "allow", ...(client ? ["--device", client] : ["--this-client"]), "--", project],
    { stdout: "inherit", stderr: "inherit" });
  process.exit(await grant.exited);
}
