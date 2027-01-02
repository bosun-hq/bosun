"use client";

import { Button } from "@/ui/button";
import { cn } from "@/lib/utils";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { XIcon } from "lucide-react";
import type * as React from "react";

function Dialog({
	...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) {
	return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({
	...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Trigger>) {
	return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({
	...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Portal>) {
	return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({
	...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Close>) {
	return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>) {
	return (
		<DialogPrimitive.Overlay
			data-slot="dialog-overlay"
			className={cn(
				"data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] duration-[var(--motion-normal)] ease-[var(--ease-snappy)] data-[state=closed]:animate-out data-[state=open]:animate-in motion-reduce:animate-none",
				className,
			)}
			{...props}
		/>
	);
}

function DialogContent({
	className,
	children,
	closeLabel,
	...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
	closeLabel?: string;
}) {
	closeLabel ??= "关闭";
	const isPlain =
		typeof className === "string" && className.includes("dialog-content-plain");

	return (
		<DialogPortal data-slot="dialog-portal">
			<DialogOverlay />
			<DialogPrimitive.Content
				data-slot="dialog-content"
				className={cn(
					"data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] duration-[var(--motion-normal)] ease-[var(--ease-snappy)] data-[state=closed]:animate-out data-[state=open]:animate-in motion-reduce:animate-none sm:max-w-lg",
					!isPlain &&
						"max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto border-0 bg-[var(--elevated-default)] p-5 shadow-[var(--shadow-modal)] ring-[0.5px] ring-[var(--border-default)] ring-inset [border-radius:var(--ui-dialog-radius)] [scrollbar-color:var(--border)_transparent] [scrollbar-width:thin]",
					className,
				)}
				{...props}
			>
				{children}
				<DialogPrimitive.Close asChild>
					<Button
						variant="ghost"
						size="icon-32"
						className="absolute top-4 right-4 z-20"
						aria-label={closeLabel}
					>
						<XIcon aria-hidden="true" />
					</Button>
				</DialogPrimitive.Close>
			</DialogPrimitive.Content>
		</DialogPortal>
	);
}

function DialogHeader({
	className,
	...props
}: React.ComponentPropsWithoutRef<"div">) {
	return (
		<div
			data-slot="dialog-header"
			className={cn("flex shrink-0 flex-col gap-2 pr-8 text-left", className)}
			{...props}
		/>
	);
}

function DialogFooter({
	className,
	...props
}: React.ComponentPropsWithoutRef<"div">) {
	return (
		<div
			data-slot="dialog-footer"
			className={cn(
				"flex shrink-0 flex-col-reverse gap-2 sm:flex-row sm:justify-end",
				className,
			)}
			{...props}
		/>
	);
}

function DialogTitle({
	className,
	...props
}: React.ComponentPropsWithRef<typeof DialogPrimitive.Title>) {
	return (
		<DialogPrimitive.Title
			data-slot="dialog-title"
			className={cn("font-semibold text-lg leading-7", className)}
			{...props}
		/>
	);
}

function DialogDescription({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>) {
	return (
		<DialogPrimitive.Description
			data-slot="dialog-description"
			className={cn("text-muted-foreground text-sm leading-6", className)}
			{...props}
		/>
	);
}

export {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogOverlay,
	DialogPortal,
	DialogTitle,
	DialogTrigger,
};
