import { ChevronDown, KeyRound, LogOut } from "lucide-react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { toast } from "sonner";
import type { AdminPage } from "../../api/src/admin-page.ts";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { auth, authErrorText } from "./auth";
import { Devices } from "./devices";
import { BosunMark } from "./layout";
import { Users } from "./users";

async function addPasskey() {
  const failed = "通行密钥没有添加成功，请重新登录后再试。";
  try {
    const result = await auth.passkey.addPasskey();
    if (result?.error) toast.error(authErrorText(result.error, failed));
    else toast.success("通行密钥已添加，下次可以用它登录。");
  } catch { toast.error(failed); }
}

async function signOut() {
  const result = await auth.signOut().catch(() => undefined);
  if (!result || result.error) toast.error("退出失败，请重试。");
  else location.href = "/admin/sign-in";
}

export function Home({ email, admin, account, devices }: Extract<AdminPage, { page: "home" }>) {
  const [tab, setTab] = useQueryState("tab", parseAsStringLiteral(["users", "devices"]).withDefault("users"));
  const myDevices = <Devices account={account} devices={devices} />;
  return (
    <>
      <header className="sticky top-0 z-20 border-[var(--border-light)] border-b bg-background">
        <div className="mx-auto flex h-14 max-w-[1200px] items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex shrink-0 items-center gap-2 font-semibold"><BosunMark />Bosun<span className="hidden font-normal text-muted-foreground sm:inline">管理后台</span></div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="min-w-0 font-normal [--ui-button-font-weight:400]"><span className="truncate">{email}</span><ChevronDown /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => void addPasskey()}><KeyRound />添加通行密钥</DropdownMenuItem>
              <DropdownMenuItem onClick={() => void signOut()}><LogOut />退出登录</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <main className="mx-auto max-w-[1200px] px-4 py-6 sm:px-6 sm:py-8">
        {admin ? (
          <Tabs value={tab} onValueChange={value => void setTab(value as typeof tab)} className="gap-6">
            <TabsList><TabsTrigger value="users">用户管理</TabsTrigger><TabsTrigger value="devices">我的设备</TabsTrigger></TabsList>
            <TabsContent value="users"><Users /></TabsContent>
            <TabsContent value="devices">{myDevices}</TabsContent>
          </Tabs>
        ) : myDevices}
      </main>
    </>
  );
}
