import { ChevronsUpDown, KeyRound, LogOut, Users as UsersIcon } from "lucide-react";
import { toast } from "sonner";
import type { AdminPage } from "../../api/src/admin-page.ts";
import { Button } from "@/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger } from "@/ui/sidebar";
import { auth, authErrorText } from "./auth";
import { BosunMark, Centered } from "./layout";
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

function NavUser({ email }: { email: string }) {
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton size="lg" aria-label={`${email} 的账号操作`} className="group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:justify-center">
              <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-full bg-sidebar-accent font-semibold uppercase">{email[0]}</span>
              <span className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
                <span className="block truncate" title={email}>{email}</span>
                <span className="block font-normal text-sidebar-foreground/60 text-xs">管理员</span>
              </span>
              <ChevronsUpDown className="text-sidebar-foreground/60 group-data-[collapsible=icon]:hidden" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" sideOffset={10} className="min-w-52">
            <DropdownMenuItem onClick={() => void addPasskey()}><KeyRound />添加通行密钥</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void signOut()}><LogOut />退出登录</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function AppSidebar({ email }: { email: string }) {
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild className="group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:justify-center [&>svg]:size-7">
              <a href="/admin" aria-label="Bosun 管理后台">
                <BosunMark size={28} />
                <span className="font-semibold text-base group-data-[collapsible=icon]:hidden">Bosun <span className="font-normal text-sidebar-foreground/60">管理后台</span></span>
              </a>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="管理后台">
          <SidebarGroup>
            <SidebarGroupLabel>管理</SidebarGroupLabel>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton asChild isActive tooltip="用户管理"><a href="/admin" aria-current="page"><UsersIcon /><span>用户管理</span></a></SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroup>
        </nav>
      </SidebarContent>
      <SidebarFooter><NavUser email={email} /></SidebarFooter>
    </Sidebar>
  );
}

/** Anyone who can sign in to the server can open this page, and only the admin has something to manage here. */
function NotAdmin({ email }: { email: string }) {
  return (
    <Centered title="这里只给管理员使用" detail={<><span className="break-all font-medium text-foreground">{email}</span> 不是这个服务器的管理员。你的设备在 Bosun 应用的设置里管理。</>}>
      <div className="flex flex-col gap-3">
        <Button variant="outline" iconLeft={<KeyRound />} onClick={() => void addPasskey()}>添加通行密钥</Button>
        <Button variant="ghost" iconLeft={<LogOut />} onClick={() => void signOut()}>退出登录</Button>
      </div>
    </Centered>
  );
}

export function Home({ email, admin }: Extract<AdminPage, { page: "home" }>) {
  if (!admin) return <NotAdmin email={email} />;
  return (
    <SidebarProvider defaultOpen={!document.cookie.includes("sidebar_state=false")}>
      <AppSidebar email={email} />
      <section className="flex min-h-svh min-w-0 flex-1 flex-col bg-background">
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-3 border-[var(--border-light)] border-b bg-[var(--elevated-blur)] px-4 backdrop-blur-md md:px-6">
          <SidebarTrigger className="size-9 bg-transparent" />
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border-default)]" />
          <p className="text-muted-foreground text-sm">管理<span aria-hidden="true" className="mx-2 text-[var(--text-disabled)]">/</span><span className="text-foreground">用户管理</span></p>
        </header>
        <main className="flex min-w-0 flex-1 flex-col p-4 md:p-6 lg:p-8"><Users /></main>
      </section>
    </SidebarProvider>
  );
}
