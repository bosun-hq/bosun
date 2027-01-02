"use client";

import { cn } from "@/lib/utils";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import type * as React from "react";

function Tabs({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
	return (
		<TabsPrimitive.Root
			data-slot="tabs"
			className={cn("flex min-w-0 flex-col gap-2", className)}
			{...props}
		/>
	);
}

function TabsList({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.List>) {
	return (
		<TabsPrimitive.List
			data-slot="tabs-list"
			className={cn(
				"inline-flex h-10 w-fit items-center justify-center gap-0.5 rounded-full bg-[var(--fill-weak)] p-1 text-muted-foreground ring-1 ring-[var(--border-default)] ring-inset",
				className,
			)}
			{...props}
		/>
	);
}

function TabsTrigger({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
	return (
		<TabsPrimitive.Trigger
			data-slot="tabs-trigger"
			className={cn(
				"inline-flex h-8 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border-0 bg-transparent px-4 font-medium text-muted-foreground text-sm leading-5 outline-none transition-[color,box-shadow,background-color] duration-[var(--motion-fast)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-[var(--elevated-medium)] data-[state=active]:text-foreground data-[state=active]:shadow-[var(--shadow-subtle)] data-[state=active]:ring-1 data-[state=active]:ring-[var(--border-light)] data-[state=active]:ring-inset motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
				className,
			)}
			{...props}
		/>
	);
}

function TabsContent({
	className,
	...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
	return (
		<TabsPrimitive.Content
			data-slot="tabs-content"
			className={cn(
				"min-w-0 flex-1 outline-none focus-visible:ring-[var(--ui-control-ring-width)] focus-visible:ring-ring/35",
				className,
			)}
			{...props}
		/>
	);
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
