"use client";

import { cn } from "@/lib/utils";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { CheckIcon, ChevronRightIcon, CircleIcon } from "lucide-react";
import type * as React from "react";

function DropdownMenu({
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Root>) {
	return <DropdownMenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuPortal({
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Portal>) {
	return (
		<DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
	);
}

function DropdownMenuTrigger({
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Trigger>) {
	return (
		<DropdownMenuPrimitive.Trigger
			data-slot="dropdown-menu-trigger"
			{...props}
		/>
	);
}

function DropdownMenuContent({
	className,
	sideOffset = 4,
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>) {
	return (
		<DropdownMenuPrimitive.Portal>
			<DropdownMenuPrimitive.Content
				data-slot="dropdown-menu-content"
				sideOffset={sideOffset}
				className={cn(
					"data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 z-[60] max-h-(--radix-dropdown-menu-content-available-height) min-w-[10rem] max-w-[calc(100vw-2rem)] space-y-0.5 overflow-y-auto overflow-x-hidden border border-[var(--border-light)] bg-[var(--elevated-medium)] p-1 text-popover-foreground shadow-[var(--shadow-popover)] duration-[var(--motion-normal)] ease-out [border-radius:var(--ui-menu-radius)] [scrollbar-color:var(--border)_transparent] [scrollbar-width:thin] data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:duration-150 data-[state=closed]:ease-in motion-reduce:animate-none",
					className,
				)}
				{...props}
			/>
		</DropdownMenuPrimitive.Portal>
	);
}

function DropdownMenuGroup({
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Group>) {
	return (
		<DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
	);
}

function DropdownMenuItem({
	className,
	inset,
	variant = "default",
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> & {
	inset?: boolean;
	variant?: "default" | "destructive";
}) {
	return (
		<DropdownMenuPrimitive.Item
			data-slot="dropdown-menu-item"
			data-inset={inset}
			data-variant={variant}
			className={cn(
				"data-[variant=destructive]:*:[svg]:!text-destructive relative flex min-h-9 cursor-default select-none items-center gap-2 px-2.5 py-2 font-normal text-foreground text-sm leading-5 outline-hidden transition-colors duration-[var(--motion-fast)] [border-radius:var(--ui-menu-item-radius,0.5rem)] [overflow-wrap:anywhere] focus:bg-[var(--fill-weak)] data-[disabled]:pointer-events-none data-[inset]:pl-8 data-[disabled]:text-[var(--text-disabled)] data-[variant=destructive]:text-destructive data-[disabled]:opacity-100 motion-reduce:transition-none data-[variant=destructive]:focus:[background:color-mix(in_srgb,var(--destructive)_10%,transparent)] data-[variant=destructive]:focus:[color:var(--destructive)] [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0",
				className,
			)}
			{...props}
		/>
	);
}

function DropdownMenuCheckboxItem({
	className,
	children,
	checked,
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem>) {
	return (
		<DropdownMenuPrimitive.CheckboxItem
			data-slot="dropdown-menu-checkbox-item"
			className={cn(
				"relative flex min-h-9 cursor-default select-none items-center gap-2 py-2 pr-2.5 pl-8 font-normal text-foreground text-sm leading-5 outline-hidden transition-colors duration-[var(--motion-fast)] [border-radius:var(--ui-menu-item-radius,0.5rem)] [overflow-wrap:anywhere] focus:bg-[var(--fill-weak)] data-[disabled]:pointer-events-none data-[state=checked]:bg-[var(--fill-weak)] data-[disabled]:text-[var(--text-disabled)] data-[disabled]:opacity-100 data-[state=checked]:focus:bg-[var(--fill-default)] motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
				className,
			)}
			checked={checked}
			{...props}
		>
			<span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
				<DropdownMenuPrimitive.ItemIndicator>
					<CheckIcon className="size-4" />
				</DropdownMenuPrimitive.ItemIndicator>
			</span>
			{children}
		</DropdownMenuPrimitive.CheckboxItem>
	);
}

function DropdownMenuRadioGroup({
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioGroup>) {
	return (
		<DropdownMenuPrimitive.RadioGroup
			data-slot="dropdown-menu-radio-group"
			{...props}
		/>
	);
}

function DropdownMenuRadioItem({
	className,
	children,
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>) {
	return (
		<DropdownMenuPrimitive.RadioItem
			data-slot="dropdown-menu-radio-item"
			className={cn(
				"relative flex min-h-9 cursor-default select-none items-center gap-2 py-2 pr-2.5 pl-8 font-normal text-foreground text-sm leading-5 outline-hidden transition-colors duration-[var(--motion-fast)] [border-radius:var(--ui-menu-item-radius,0.5rem)] [overflow-wrap:anywhere] focus:bg-[var(--fill-weak)] data-[disabled]:pointer-events-none data-[state=checked]:bg-[var(--fill-weak)] data-[disabled]:text-[var(--text-disabled)] data-[disabled]:opacity-100 data-[state=checked]:focus:bg-[var(--fill-default)] motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
				className,
			)}
			{...props}
		>
			<span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
				<DropdownMenuPrimitive.ItemIndicator>
					<CircleIcon className="size-2 fill-current" />
				</DropdownMenuPrimitive.ItemIndicator>
			</span>
			{children}
		</DropdownMenuPrimitive.RadioItem>
	);
}

function DropdownMenuLabel({
	className,
	inset,
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & {
	inset?: boolean;
}) {
	return (
		<DropdownMenuPrimitive.Label
			data-slot="dropdown-menu-label"
			data-inset={inset}
			className={cn(
				"px-2 pt-1.5 pb-0.5 font-medium text-muted-foreground text-xs leading-4 tracking-[var(--ui-menu-label-letter-spacing)] [font-family:var(--ui-menu-label-font-family)] [text-transform:var(--ui-menu-label-text-transform)] data-[inset]:pl-8",
				className,
			)}
			{...props}
		/>
	);
}

function DropdownMenuSeparator({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>) {
	return (
		<DropdownMenuPrimitive.Separator
			data-slot="dropdown-menu-separator"
			className={cn("mx-2 my-1 h-px bg-[var(--border-light)]", className)}
			{...props}
		/>
	);
}

function DropdownMenuShortcut({
	className,
	...props
}: React.ComponentPropsWithoutRef<"span">) {
	return (
		<span
			data-slot="dropdown-menu-shortcut"
			className={cn(
				"ml-auto text-muted-foreground text-xs tracking-[var(--ui-shortcut-tracking)]",
				className,
			)}
			{...props}
		/>
	);
}

function DropdownMenuSub({
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Sub>) {
	return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTriggerBare({
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger>) {
	return (
		<DropdownMenuPrimitive.SubTrigger
			data-slot="dropdown-menu-sub-trigger"
			{...props}
		/>
	);
}

function DropdownMenuSubTrigger({
	className,
	inset,
	children,
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> & {
	inset?: boolean;
}) {
	return (
		<DropdownMenuPrimitive.SubTrigger
			data-slot="dropdown-menu-sub-trigger"
			data-inset={inset}
			className={cn(
				"flex min-h-9 cursor-default select-none items-center gap-2 px-2.5 py-2 font-normal text-foreground text-sm leading-5 outline-hidden transition-colors duration-[var(--motion-fast)] [border-radius:var(--ui-menu-item-radius,0.5rem)] [overflow-wrap:anywhere] focus:bg-[var(--fill-weak)] data-[state=open]:bg-[var(--fill-weak)] data-[inset]:pl-8 motion-reduce:transition-none",
				className,
			)}
			{...props}
		>
			{children}
			<ChevronRightIcon className="ml-auto size-4" />
		</DropdownMenuPrimitive.SubTrigger>
	);
}

function DropdownMenuSubContent({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>) {
	return (
		<DropdownMenuPrimitive.SubContent
			data-slot="dropdown-menu-sub-content"
			className={cn(
				"data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 z-[60] max-h-(--radix-dropdown-menu-content-available-height) min-w-[10rem] max-w-[calc(100vw-2rem)] space-y-0.5 overflow-y-auto overflow-x-hidden border border-[var(--border-light)] bg-[var(--elevated-medium)] p-1 text-popover-foreground shadow-[var(--shadow-popover)] duration-[var(--motion-normal)] ease-out [border-radius:var(--ui-menu-radius)] [scrollbar-color:var(--border)_transparent] [scrollbar-width:thin] data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:duration-150 data-[state=closed]:ease-in motion-reduce:animate-none",
				className,
			)}
			{...props}
		/>
	);
}

export {
	DropdownMenu,
	DropdownMenuPortal,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuItem,
	DropdownMenuCheckboxItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubTrigger,
	DropdownMenuSubTriggerBare,
	DropdownMenuSubContent,
};
