import { KeyRound } from "lucide-react";
import { type FormEvent, useState } from "react";
import type { AdminPage } from "../../api/src/admin-page.ts";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { auth, authErrorText } from "./auth";
import { Centered, Notice } from "./layout";

const GitHub = () => (
  <svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.34c-2.23.48-2.7-1.07-2.7-1.07-.36-.93-.89-1.17-.89-1.17-.73-.5.05-.49.05-.49.8.06 1.23.83 1.23.83.72 1.22 1.88.87 2.34.66.07-.52.28-.87.5-1.07-1.77-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.83-2.15-.09-.2-.36-1.01.07-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.03 2.2-.82 2.2-.82.43 1.11.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8 8 0 0 0 8 0Z" /></svg>
);
const Google = () => (
  <svg viewBox="0 0 48 48"><path fill="#4285F4" d="M45 24.5c0-1.6-.1-2.8-.4-4.1H24v7.5h12.1c-.2 1.9-1.6 4.7-4.5 6.6l6.9 5.4c4.1-3.8 6.5-9.4 6.5-15.4z" /><path fill="#34A853" d="M24 46c5.9 0 10.9-2 14.5-5.3l-6.9-5.4c-1.9 1.3-4.3 2.2-7.6 2.2-5.8 0-10.7-3.8-12.5-9.1l-7.1 5.5C8 41.1 15.4 46 24 46z" /><path fill="#FBBC05" d="M11.5 28.4a13.6 13.6 0 0 1 0-8.7l-7.1-5.6a22 22 0 0 0 0 19.8z" /><path fill="#EA4335" d="M24 10.6c4.1 0 6.9 1.8 8.5 3.3l6.1-6C34.9 4.3 29.9 2 24 2 15.4 2 8 6.9 4.4 14.1l7.1 5.6C13.3 14.4 18.2 10.6 24 10.6z" /></svg>
);

export function SignIn({ machine, email: byEmail, github, google }: Extract<AdminPage, { page: "sign-in" }>) {
  const destination = machine ? "/admin/machine-sign-in" : "/admin";
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => new URLSearchParams(location.search).has("error") ? "登录没有完成。这个账号可能没有受邀，或者授权被取消了。" : "");

  /** Runs one request at a time. `leaves` keeps the page busy until the browser has gone to the next one. */
  async function run(request: () => Promise<{ error?: { code?: string; status?: number } | null } | undefined>, fallback: string, leaves: boolean, done?: () => void) {
    setBusy(true);
    setError("");
    try {
      const result = await request();
      if (!result?.error) {
        done?.();
        if (leaves) return;
      } else setError(authErrorText(result.error, fallback));
    } catch { setError(fallback); }
    setBusy(false);
  }
  const enter = () => { location.href = destination; };
  const send = () => run(() => auth.emailOtp.sendVerificationOtp({ email, type: "sign-in" }), "验证码发送失败，请检查网络后重试。", false, () => {
    setCode("");
    setSent(true);
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    void (sent ? run(() => auth.signIn.emailOtp({ email, otp: code }), "登录失败，请重试。", true, enter) : send());
  };
  const social = (provider: "github" | "google", label: string) =>
    run(() => auth.signIn.social({ provider, callbackURL: destination, errorCallbackURL: `/admin/sign-in${machine ? "?machine=1" : ""}` }), `没能打开 ${label} 登录，请重试。`, true);

  return (
    <Centered
      title={sent ? "输入验证码" : machine ? "登录后批准命令行" : "登录管理后台"}
      detail={sent ? <>如果 <span className="break-all font-medium text-foreground">{email}</span> 可以登录，验证码已经发到这个邮箱。</>
        : machine ? "登录后，输入终端里显示的代码。" : "查看你的设备。管理员还可以管理这个服务器上的用户。"}
    >
      <div className="flex flex-col gap-3">
        {byEmail && (
          <form onSubmit={submit} className="flex flex-col gap-3">
            {sent ? (
              <div className="flex flex-col gap-2">
                <Label htmlFor="code">6 位验证码</Label>
                <Input id="code" autoFocus required autoComplete="one-time-code" inputMode="numeric" pattern="\d{6}" title="6 位数字" maxLength={6}
                  className="text-center text-lg tabular-nums tracking-[0.4em]" value={code} onChange={event => setCode(event.target.value.normalize("NFKC").replace(/\D/g, ""))} />
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Label htmlFor="email">邮箱</Label>
                <Input id="email" type="email" required autoComplete="username" placeholder="you@example.com" value={email} onChange={event => setEmail(event.target.value)} />
              </div>
            )}
            <Button type="submit" disabled={busy}>{sent ? "登录" : "发送验证码"}</Button>
            {sent && (
              <div className="flex justify-between">
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { setSent(false); setError(""); }}>换个邮箱</Button>
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void send()}>重新发送</Button>
              </div>
            )}
          </form>
        )}
        {!sent && (
          <>
            {byEmail && <div className="flex items-center gap-3 py-1 text-[var(--text-helper)] text-xs before:h-px before:flex-1 before:bg-[var(--border-light)] after:h-px after:flex-1 after:bg-[var(--border-light)]">或</div>}
            {github && <Button variant="outline" iconLeft={<GitHub />} disabled={busy} onClick={() => void social("github", "GitHub")}>用 GitHub 登录</Button>}
            {google && <Button variant="outline" iconLeft={<Google />} disabled={busy} onClick={() => void social("google", "Google")}>用 Google 登录</Button>}
            <Button variant="outline" iconLeft={<KeyRound />} disabled={busy} onClick={() => void run(() => auth.signIn.passkey(), "没能用通行密钥登录，请重试。", true, enter)}>用通行密钥登录</Button>
          </>
        )}
        <Notice error={!!error}>{error}</Notice>
      </div>
    </Centered>
  );
}
