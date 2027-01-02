"use client";

import { cn } from "@/lib/utils";
import type * as React from "react";

function Table({ className, ...props }: React.ComponentProps<"table">) {
	return (
		<table
			data-slot="table"
			className={cn(
				"w-full min-w-full caption-bottom border-separate border-spacing-0 text-foreground text-sm leading-5",
				className,
			)}
			{...props}
		/>
	);
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
	return (
		<thead
			data-slot="table-header"
			className={cn("[&_tr]:border-0", className)}
			{...props}
		/>
	);
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
	return (
		<tbody
			data-slot="table-body"
			className={cn("[&_tr:last-child]:border-0", className)}
			{...props}
		/>
	);
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
	return (
		<tfoot
			data-slot="table-footer"
			className={cn(
				"border-[var(--border-light)] bg-[var(--fill-weak)] font-medium [border-top-width:var(--ui-table-row-border-width)] [&>tr]:last:border-b-0",
				className,
			)}
			{...props}
		/>
	);
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
	return (
		<tr
			data-slot="table-row"
			className={cn(
				"border-0 transition-colors duration-[var(--motion-fast)]",
				className,
			)}
			{...props}
		/>
	);
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
	return (
		<th
			data-slot="table-head"
			className={cn(
				"h-9 whitespace-nowrap px-3 text-left align-middle font-semibold text-muted-foreground text-xs leading-4 tracking-[var(--ui-table-head-letter-spacing)] [font-family:var(--ui-table-head-font-family)] [text-transform:var(--ui-table-head-text-transform)] first:pl-4 last:pr-4 [&>[role=checkbox]]:translate-y-[2px] [tbody_&]:h-auto [tbody_&]:border-[var(--border-light)] [tbody_&]:border-b [tbody_&]:py-2.5 [tbody_tr:hover>&]:bg-[linear-gradient(var(--fill-weak),var(--fill-weak))] [tbody_tr:hover>&]:first:rounded-l-lg [tbody_tr:hover>&]:last:rounded-r-lg [tbody_tr:last-child>&]:border-b-0 [tbody_tr[data-state=selected]:hover>&]:bg-[linear-gradient(var(--fill-medium),var(--fill-medium))] [tbody_tr[data-state=selected]>&]:bg-[linear-gradient(var(--fill-default),var(--fill-default))] [tbody_tr[data-state=selected]>&]:first:rounded-l-lg [tbody_tr[data-state=selected]>&]:last:rounded-r-lg [thead_&]:bg-[var(--dt-header-bg)] [thead_&]:first:rounded-l-full [thead_&]:last:rounded-r-full",
				className,
			)}
			{...props}
		/>
	);
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
	return (
		<td
			data-slot="table-cell"
			className={cn(
				"h-[52px] border-[var(--border-light)] border-b px-3 py-2 align-middle transition-colors duration-[var(--motion-fast)] first:pl-4 last:pr-4 [&>[role=checkbox]]:translate-y-[2px] [tbody_tr:hover>&]:bg-[linear-gradient(var(--fill-weak),var(--fill-weak))] [tbody_tr:hover>&]:first:rounded-l-lg [tbody_tr:hover>&]:last:rounded-r-lg [tbody_tr:last-child>&]:border-b-0 [tbody_tr[data-state=selected]:hover>&]:bg-[linear-gradient(var(--fill-medium),var(--fill-medium))] [tbody_tr[data-state=selected]>&]:bg-[linear-gradient(var(--fill-default),var(--fill-default))] [tbody_tr[data-state=selected]>&]:first:rounded-l-lg [tbody_tr[data-state=selected]>&]:last:rounded-r-lg",
				className,
			)}
			{...props}
		/>
	);
}

function TableCaption({
	className,
	...props
}: React.ComponentProps<"caption">) {
	return (
		<caption
			data-slot="table-caption"
			className={cn(
				"mt-4 text-muted-foreground tracking-[var(--ui-table-caption-letter-spacing)] [font-family:var(--ui-table-caption-font-family)] [font-size:var(--ui-table-caption-font-size)] [line-height:var(--ui-table-caption-line-height)] [text-transform:var(--ui-table-caption-text-transform)]",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Table,
	TableHeader,
	TableBody,
	TableFooter,
	TableHead,
	TableRow,
	TableCell,
	TableCaption,
};
