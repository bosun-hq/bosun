import { cn } from "@/lib/utils";
import * as ToggleGroupPrimitive from "@radix-ui/react-toggle-group";
import type * as React from "react";

function ToggleGroup({
	className,
	...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Root>) {
	return (
		<ToggleGroupPrimitive.Root
			data-slot="toggle-group"
			className={cn(
				"inline-flex w-fit items-center gap-0.5 rounded-full bg-[var(--fill-weak)] p-1 ring-1 ring-[var(--border-default)] ring-inset",
				className,
			)}
			{...props}
		/>
	);
}

function ToggleGroupItem({
	className,
	...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Item>) {
	return (
		<ToggleGroupPrimitive.Item
			data-slot="toggle-group-item"
			className={cn(
				"inline-flex min-w-0 flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border-0 bg-transparent font-medium text-muted-foreground leading-5 shadow-none outline-none transition-[color,background-color,box-shadow] duration-[var(--motion-fast)] hover:text-foreground focus:z-10 focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=on]:bg-[var(--elevated-medium)] data-[state=on]:text-foreground data-[state=on]:shadow-[var(--shadow-subtle)] data-[state=on]:ring-1 data-[state=on]:ring-[var(--border-light)] data-[state=on]:ring-inset motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0 h-7 px-3.5 text-xs",
				className,
			)}
			{...props}
		/>
	);
}

export { ToggleGroup, ToggleGroupItem };
