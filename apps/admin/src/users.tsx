import type { ColumnDef } from "@tanstack/react-table";
import { Ban, Calendar, Clock, Hash, Mail, MoreHorizontal, UserCheck, UserPlus, UserX } from "lucide-react";
import { parseAsArrayOf, parseAsInteger, parseAsString, useQueryState, useQueryStates } from "nuqs";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import type { AdminUser, AdminUsers, AdminUserStatus } from "../../api/src/admin-page.ts";
import { DataTable, DataTableColumnHeader, DataTableToolbar, getSortingStateParser, useDataTable } from "@/data-table";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/ui/alert-dialog";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/dropdown-menu";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { CopyableId } from "./copy-button";
import { formatTime } from "./format";
import { PageTitle } from "./layout";

const NO_USERS: AdminUser[] = [];
const PER_PAGE = 20;
const DAY = 24 * 3600_000;

const statuses: Record<AdminUserStatus, { label: string; icon: typeof Ban; className: string }> = {
  active: { label: "正常", icon: UserCheck, className: "[--ui-badge-outline-bg:var(--success-weak)] [--ui-badge-outline-border:transparent] [--ui-badge-outline-foreground:var(--success)]" },
  signed_in: { label: "未完成设置", icon: Clock, className: "[--ui-badge-outline-foreground:var(--muted-foreground)]" },
  invited: { label: "已邀请", icon: UserPlus, className: "[--ui-badge-outline-foreground:var(--muted-foreground)]" },
  disabled: { label: "已停用", icon: UserX, className: "[--ui-badge-outline-bg:color-mix(in_srgb,var(--destructive)_10%,transparent)] [--ui-badge-outline-border:transparent] [--ui-badge-outline-foreground:var(--destructive)]" },
};

/** These forms answer with a redirect to the page, which is not followed. */
async function post(path: string, body: Record<string, string>): Promise<boolean> {
  try {
    const response = await fetch(path, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });
    return response.type === "opaqueredirect";
  } catch { return false; }
}

/** The page of users for `query`. It keeps the last one while the next is on its way. */
function useUsers(query: string) {
  const [state, setState] = useState<{ data?: AdminUsers; fetching: boolean; failed: boolean }>({ fetching: true, failed: false });
  const [round, setRound] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setState(last => ({ ...last, fetching: true }));
    fetch(`/admin/users?${query}`, { signal: abort.signal }).then(async response => {
      if (response.status === 401) return location.assign("/admin/sign-in");
      if (!response.ok) throw new Error(String(response.status));
      setState({ data: await response.json() as AdminUsers, fetching: false, failed: false });
    }).catch(() => { if (!abort.signal.aborted) setState(last => ({ ...last, fetching: false, failed: true })); });
    return () => abort.abort();
  }, [query, round]);
  return { ...state, reload: useCallback(() => setRound(value => value + 1), []) };
}

export function Users() {
  const [page] = useQueryState("page", parseAsInteger.withDefault(1));
  const [perPage] = useQueryState("perPage", parseAsInteger.withDefault(PER_PAGE));
  const [{ email, status, createdAt }] = useQueryStates({ email: parseAsString.withDefault(""), status: parseAsArrayOf(parseAsString).withDefault([]), createdAt: parseAsString.withDefault("") });
  const [sorting] = useQueryState("sort", getSortingStateParser<AdminUser>(new Set(["email", "createdAt"])).withDefault([{ id: "createdAt", desc: true }]));
  const sort = sorting[0];

  const query = useMemo(() => {
    const params = new URLSearchParams({ page: String(page), perPage: String(perPage), sort: sort?.id ?? "createdAt", order: sort?.desc === false ? "asc" : "desc" });
    if (email) params.set("search", email);
    if (status.length) params.set("status", status.join(","));
    const [from, to] = createdAt.split(",");
    if (from) params.set("from", from);
    // The calendar gives the start of the last day.
    if (to || from) params.set("to", String(Number(to || from) + DAY));
    return params.toString();
  }, [page, perPage, email, status, createdAt, sort]);
  const { data, fetching, failed, reload } = useUsers(query);

  const [inviting, setInviting] = useState(false);
  const [disabling, setDisabling] = useState<AdminUser | null>(null);

  const columns = useMemo<ColumnDef<AdminUser>[]>(() => [
    {
      id: "email", accessorKey: "email", size: 280, minSize: 220,
      header: ({ column }) => <DataTableColumnHeader column={column} title="邮箱" />,
      cell: ({ row }) => (
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium" title={row.original.email}>{row.original.email}</span>
          {row.original.admin && <Badge variant="outline">管理员</Badge>}
        </div>
      ),
      meta: { label: "邮箱", variant: "text", placeholder: "搜索邮箱或账户 ID", icon: Mail },
      enableColumnFilter: true, enableHiding: false,
    },
    {
      id: "status", accessorKey: "status", size: 130, minSize: 120,
      header: ({ column }) => <DataTableColumnHeader column={column} title="状态" />,
      cell: ({ row }) => {
        const { label, className } = statuses[row.original.status];
        return <Badge variant="outline" className={className}>{label}</Badge>;
      },
      meta: { label: "状态", variant: "multiSelect", options: Object.entries(statuses).map(([value, { label, icon }]) => ({ value, label, icon })) },
      enableColumnFilter: true, enableSorting: false,
    },
    {
      id: "account", accessorKey: "account", size: 240, minSize: 200,
      header: ({ column }) => <DataTableColumnHeader column={column} title="账户 ID" />,
      cell: ({ row }) => row.original.account ? <CopyableId value={row.original.account} label="账户 ID" /> : <span className="text-[var(--text-helper)]">—</span>,
      meta: { label: "账户 ID", icon: Hash }, enableSorting: false,
    },
    {
      id: "createdAt", accessorKey: "createdAt", size: 180, minSize: 168,
      header: ({ column }) => <DataTableColumnHeader column={column} title="首次登录" />,
      cell: ({ row }) => <div className="whitespace-nowrap text-muted-foreground text-xs tabular-nums">{formatTime(row.original.createdAt)}</div>,
      meta: { label: "首次登录", variant: "dateRange", icon: Calendar }, enableColumnFilter: true,
    },
    {
      id: "actions", size: 72, minSize: 72, header: () => <span className="sr-only">操作</span>,
      cell: ({ row }) => row.original.status === "active" && !row.original.admin && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-32" aria-label={`${row.original.email} 的操作`}><MoreHorizontal /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => setDisabling(row.original)}><Ban />停用账户</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
      enableSorting: false, enableHiding: false,
    },
  ], []);

  const { table } = useDataTable({
    data: data?.users ?? NO_USERS,
    columns,
    pageCount: Math.max(1, Math.ceil((data?.total ?? 0) / perPage)),
    clearOnDefault: true,
    initialState: { pagination: { pageIndex: 0, pageSize: PER_PAGE }, sorting: [{ id: "createdAt", desc: true }], columnPinning: { left: ["email"], right: ["actions"] } },
    getRowId: row => row.email,
  });

  return (
    <section>
      <PageTitle title="用户管理" detail={data ? `共 ${data.total} 个符合条件的用户，包括还没登录的受邀邮箱。` : "能登录这个服务器的用户，包括还没登录的受邀邮箱。"}
        action={<Button size="36" iconLeft={<UserPlus />} onClick={() => setInviting(true)}>邀请用户</Button>} />
      {failed && (
        <div role="alert" className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-destructive/10 px-4 py-2 text-destructive text-sm">
          用户列表加载失败。<Button variant="ghost" size="sm" onClick={reload}>重试</Button>
        </div>
      )}
      <DataTable table={table} isLoading={fetching && !data} isFetching={fetching}><DataTableToolbar table={table} /></DataTable>
      <InviteDialog open={inviting} onOpenChange={setInviting} onInvited={reload} />
      <DisableDialog user={disabling} onClose={() => setDisabling(null)} onDisabled={reload} />
    </section>
  );
}

function InviteDialog({ open, onOpenChange, onInvited }: { open: boolean; onOpenChange: (open: boolean) => void; onInvited: () => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const ok = await post("/admin/invite", { email });
    setBusy(false);
    if (!ok) return void toast.error("邀请失败，请检查邮箱后重试。");
    toast.success(`${email} 现在可以登录了`);
    setEmail("");
    onOpenChange(false);
    onInvited();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle>邀请用户</DialogTitle>
          <DialogDescription>这个邮箱会获得登录权限。Bosun 不会发邀请邮件，请自己告诉对方用这个邮箱登录。</DialogDescription>
        </DialogHeader>
        <form onSubmit={event => void submit(event)} className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <Label htmlFor="invite-email">邮箱</Label>
            <Input id="invite-email" type="email" required maxLength={254} autoComplete="off" placeholder="name@example.com" value={email} onChange={event => setEmail(event.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit" disabled={busy}>邀请</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DisableDialog({ user, onClose, onDisabled }: { user: AdminUser | null; onClose: () => void; onDisabled: () => void }) {
  const confirm = async () => {
    if (!user?.account) return;
    if (await post("/admin/disable", { account: user.account })) toast.success(`已停用 ${user.email}`);
    else toast.error("停用失败，请重试。");
    onDisabled();
  };
  return (
    <AlertDialog open={!!user} onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>停用这个账户？</AlertDialogTitle>
          <AlertDialogDescription><span className="break-all font-medium text-foreground">{user?.email}</span> 的所有设备会立刻断开，以后也不能再登录。后台里没有恢复的按钮。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void confirm()}>停用</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
