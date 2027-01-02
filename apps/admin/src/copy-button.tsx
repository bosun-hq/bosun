import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/ui/button";

/** A long identifier on one line, with a button that copies it. */
export function CopyableId({ value, label }: { value: string; label: string }) {
  const copy = () => navigator.clipboard.writeText(value).then(() => toast.success(`已复制${label}`), () => toast.error("复制失败"));
  return (
    <div className="flex min-w-0 items-center gap-1">
      <span className="truncate font-mono text-xs" title={value}>{value}</span>
      <Button variant="ghost" size="icon-32" className="size-6 text-muted-foreground [&_svg]:size-3.5" aria-label={`复制${label}`} onClick={() => void copy()}><Copy /></Button>
    </div>
  );
}
