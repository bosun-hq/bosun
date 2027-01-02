import { useState } from "react";
import type { AdminPage } from "../../api/src/admin-page.ts";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Centered, Notice } from "./layout";

const problems = {
  invalid: "代码不对或者已经过期。请检查终端里的代码，过期了就重新运行登录命令。",
  rate_limit: "尝试次数太多，请等一分钟再试。",
};

/** The form is sent as a plain page request, and the answer is this page again with a result. */
export function MachineSignIn({ result }: Extract<AdminPage, { page: "machine" }>) {
  const [code, setCode] = useState("");
  if (result === "approved") return <Centered title="已批准命令行登录" detail="请回到终端继续，再在一台已登录的 Bosun 设备上确认添加这台机器。现在可以关掉这个页面。" />;
  if (result === "no_account") {
    return (
      <Centered title="这个账号还没有用过 Bosun" detail="请先在 Bosun 应用里用这个账号登录一次，再回来批准命令行登录。">
        <Button asChild variant="outline"><a href="/admin">返回管理后台</a></Button>
      </Centered>
    );
  }
  return (
    <Centered title="批准命令行登录" detail="输入终端里显示的代码。只批准你自己刚刚启动的登录，之后还要在 Bosun 里确认添加机器。">
      <form method="post" action="/admin/machine-sign-in" className="flex flex-col gap-3">
        <Label htmlFor="code">终端里的代码</Label>
        <Input id="code" name="code" autoFocus required autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={10} pattern="[0-9A-F]{10}" title="10 位代码，由数字和字母 A 到 F 组成"
          className="text-center font-mono text-lg tracking-[0.2em]" value={code} onChange={event => setCode(event.target.value.normalize("NFKC").replace(/\s/g, "").toUpperCase())} />
        <Button type="submit">批准登录</Button>
        <Notice error={!!result}>{result && problems[result]}</Notice>
      </form>
    </Centered>
  );
}
