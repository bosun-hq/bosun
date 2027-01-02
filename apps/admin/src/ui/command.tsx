"use client";

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/ui/dialog";
import { cn } from "@/lib/utils";
import { Command as CommandPrimitive } from "cmdk";
import { SearchIcon } from "lucide-react";
import type * as React from "react";

function Command({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof CommandPrimitive>) {
	return (
		<CommandPrimitive
			data-slot="command"
			className={cn(
				"flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-popover text-popover-foreground [border-radius:inherit]",
				className,
			)}
			{...props}
		/>
	);
}

function CommandDialog({
	title,
	description,
	children,
	...props
}: React.ComponentPropsWithoutRef<typeof Dialog> & {
	title?: string;
	description?: string;
}) {
	title ??= "命令";
	description ??= "搜索命令";
	return (
		<Dialog {...props}>
			<DialogContent className="gap-0 overflow-hidden p-0">
				<DialogHeader className="sr-only">
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<Command className="**:data-[slot=command-input-wrapper]:h-16 **:data-[slot=command-input-wrapper]:pr-14">
					{children}
				</Command>
			</DialogContent>
		</Dialog>
	);
}

function CommandInput({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof CommandPrimitive.Input>) {
	return (
		<div
			data-slot="command-input-wrapper"
			className="flex h-10 items-center gap-2 border-[var(--border-light)] border-b bg-transparent px-3"
		>
			<SearchIcon
				strokeWidth={1.8}
				className="size-4 shrink-0 text-[var(--text-helper)]"
			/>
			<CommandPrimitive.Input
				data-slot="command-input"
				className={cn(
					"flex h-10 w-full min-w-0 bg-transparent py-2 text-sm leading-5 outline-hidden placeholder:text-[var(--text-helper)] disabled:cursor-not-allowed disabled:opacity-50",
					className,
				)}
				{...props}
			/>
		</div>
	);
}

function CommandList({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof CommandPrimitive.List>) {
	return (
		<CommandPrimitive.List
			data-slot="command-list"
			className={cn(
				"max-h-[min(300px,60dvh)] min-h-0 scroll-py-1 overflow-y-auto overflow-x-hidden p-1 [scrollbar-color:var(--border)_transparent] [scrollbar-width:thin]",
				className,
			)}
			{...props}
		/>
	);
}

function CommandEmpty({
	...props
}: React.ComponentPropsWithoutRef<typeof CommandPrimitive.Empty>) {
	return (
		<CommandPrimitive.Empty
			data-slot="command-empty"
			className="py-6 text-center text-muted-foreground text-sm leading-6"
			{...props}
		/>
	);
}

function CommandGroup({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof CommandPrimitive.Group>) {
	return (
		<CommandPrimitive.Group
			data-slot="command-group"
			className={cn(
				"overflow-hidden text-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:pb-0.5 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:leading-4 [&_[cmdk-group-heading]]:tracking-[var(--ui-menu-label-letter-spacing)] [&_[cmdk-group-heading]]:[font-family:var(--ui-menu-label-font-family)] [&_[cmdk-group-heading]]:[text-transform:var(--ui-menu-label-text-transform)] [&_[cmdk-group-items]]:flex [&_[cmdk-group-items]]:flex-col [&_[cmdk-group-items]]:gap-0.5",
				className,
			)}
			{...props}
		/>
	);
}

function CommandSeparator({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof CommandPrimitive.Separator>) {
	return (
		<CommandPrimitive.Separator
			data-slot="command-separator"
			className={cn("mx-2 my-1 h-px bg-[var(--border-light)]", className)}
			{...props}
		/>
	);
}

function CommandItem({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof CommandPrimitive.Item>) {
	return (
		<CommandPrimitive.Item
			data-slot="command-item"
			className={cn(
				"relative flex min-h-9 cursor-default select-none items-center gap-2 px-2.5 py-2 font-normal text-foreground text-sm leading-5 outline-hidden transition-colors duration-[var(--motion-fast)] [border-radius:var(--ui-menu-item-radius,0.5rem)] [overflow-wrap:anywhere] data-[disabled=true]:pointer-events-none data-[selected=true]:bg-[var(--fill-weak)] data-[disabled=true]:text-[var(--text-disabled)] data-[disabled=true]:opacity-100 motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0",
				className,
			)}
			{...props}
		/>
	);
}

function CommandShortcut({
	className,
	...props
}: React.ComponentPropsWithoutRef<"span">) {
	return (
		<span
			data-slot="command-shortcut"
			className={cn(
				"ml-auto text-muted-foreground text-xs tracking-[var(--ui-shortcut-tracking)]",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Command,
	CommandDialog,
	CommandInput,
	CommandList,
	CommandEmpty,
	CommandGroup,
	CommandItem,
	CommandShortcut,
	CommandSeparator,
};
