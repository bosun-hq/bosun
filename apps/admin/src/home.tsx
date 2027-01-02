import { ChevronsUpDown, KeyRound, LogOut, type LucideIcon, MonitorSmartphone, Users as UsersIcon } from "lucide-react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import type { MouseEvent } from "react";
import { toast } from "sonner";
import type { AdminPage } from "../../api/src/admin-page.ts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar } from "@/ui/sidebar";
import { auth, authErrorText } from "./auth";
import { Devices } from "./devices";
import { BosunMark } from "./layout";
import { Users } from "./users";

const tabs = ["users", "devices"] as const;
type Tab = (typeof tabs)[number];

const groups: { title: string; admin: boolean; items: { tab: Tab; title: string; icon: LucideIcon }[] }[] = [
  { title: "管理", admin: true, items: [{ tab: "users", title: "用户管理", icon: UsersIcon }] },
  { title: "账号", admin: false, items: [{ tab: "devices", title: "我的设备", icon: MonitorSmartphone }] },
];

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

function NavUser({ email, admin }: { email: string; admin: boolean }) {
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton size="lg" aria-label={`${email} 的账号操作`} className="group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:justify-center">
              <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-full bg-sidebar-accent font-semibold uppercase">{email[0]}</span>
              <span className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
                <span className="block truncate" title={email}>{email}</span>
                <span className="block font-normal text-sidebar-foreground/60 text-xs">{admin ? "管理员" : "用户"}</span>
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

function AppSidebar({ email, admin, tab, onTab }: { email: string; admin: boolean; tab: Tab; onTab: (tab: Tab) => void }) {
  const { setOpenMobile } = useSidebar();
  const open = (event: MouseEvent, next: Tab) => {
    // A new tab or window is the browser's own.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setOpenMobile(false);
    if (next !== tab) onTab(next);
  };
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
        <nav aria-label="管理后台" className="flex flex-col gap-3">
          {groups.filter(group => admin || !group.admin).map(group => (
            <SidebarGroup key={group.title}>
              <SidebarGroupLabel>{group.title}</SidebarGroupLabel>
              <SidebarMenu>
                {group.items.map(item => (
                  <SidebarMenuItem key={item.tab}>
                    <SidebarMenuButton asChild isActive={item.tab === tab} tooltip={item.title}>
                      <a href={`/admin?tab=${item.tab}`} aria-current={item.tab === tab ? "page" : undefined} onClick={event => open(event, item.tab)}><item.icon /><span>{item.title}</span></a>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter><NavUser email={email} admin={admin} /></SidebarFooter>
    </Sidebar>
  );
}

export function Home({ email, admin, account, devices }: Extract<AdminPage, { page: "home" }>) {
  const [chosen, setTab] = useQueryState("tab", parseAsStringLiteral(tabs).withDefault("users").withOptions({ history: "push" }));
  const tab = admin ? chosen : "devices";
  const group = groups.find(group => group.items.some(item => item.tab === tab))!;
  return (
    <SidebarProvider defaultOpen={!document.cookie.includes("sidebar_state=false")}>
      <AppSidebar email={email} admin={admin} tab={tab} onTab={next => void setTab(next)} />
      <section className="flex min-h-svh min-w-0 flex-1 flex-col bg-background">
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-3 border-[var(--border-light)] border-b bg-[var(--elevated-blur)] px-4 backdrop-blur-md md:px-6">
          <SidebarTrigger className="size-9 bg-transparent" />
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border-default)]" />
          <p className="text-muted-foreground text-sm">{group.title}<span aria-hidden="true" className="mx-2 text-[var(--text-disabled)]">/</span><span className="text-foreground">{group.items.find(item => item.tab === tab)!.title}</span></p>
        </header>
        <main className="flex min-w-0 flex-1 flex-col p-4 md:p-6 lg:p-8">
          {tab === "users" ? <Users /> : <Devices account={account} devices={devices} />}
        </main>
      </section>
    </SidebarProvider>
  );
}
