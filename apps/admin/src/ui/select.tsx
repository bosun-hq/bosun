"use client";

import { cn } from "@/lib/utils";
import * as SelectPrimitive from "@radix-ui/react-select";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import type * as React from "react";

function Select({
	...props
}: React.ComponentProps<typeof SelectPrimitive.Root>) {
	return <SelectPrimitive.Root data-slot="select" {...props} />;
}

function SelectGroup({
	...props
}: React.ComponentProps<typeof SelectPrimitive.Group>) {
	return <SelectPrimitive.Group data-slot="select-group" {...props} />;
}

function SelectValue({
	...props
}: React.ComponentProps<typeof SelectPrimitive.Value>) {
	return <SelectPrimitive.Value data-slot="select-value" {...props} />;
}

type SelectTriggerSize = "sm" | "md" | "lg" | "xl";
type SelectTriggerAppearance = "field" | "ghost" | "chip";

const triggerSizeClasses: Record<SelectTriggerSize, string> = {
	sm: "h-8 px-3 text-sm leading-5",
	md: "h-9 px-3 text-sm leading-5",
	lg: "h-10 px-3 text-sm leading-5",
	xl: "h-12 px-4 text-base leading-6",
};

function SelectTrigger({
	className,
	children,
	size = "lg",
	appearance = "field",
	...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & {
	size?: SelectTriggerSize;
	appearance?: SelectTriggerAppearance;
}) {
	return (
		<SelectPrimitive.Trigger
			data-slot="select-trigger"
			data-size={size}
			data-appearance={appearance}
			className={cn(
				"group flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 whitespace-nowrap text-left font-normal outline-none transition-[border-color,background-color,color,box-shadow] duration-[var(--motion-fast)] ease-out [color:var(--ui-field-foreground)] [font-family:var(--ui-field-font-family)] focus-visible:shadow-[0_0_0_2px_var(--background),0_0_0_4px_var(--border-focus)] focus-visible:outline-none data-[placeholder]:text-[var(--text-helper)] *:data-[slot=select-value]:flex *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1 *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 *:data-[slot=select-value]:truncate motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
				triggerSizeClasses[size],
				appearance === "field" &&
					"border border-[var(--border-default)] bg-[var(--elevated-medium)] [border-radius:var(--ui-field-radius)] focus-visible:border-[var(--border-focus)] enabled:hover:border-[var(--border-hover)] data-[state=open]:border-[var(--border-focus)]",
				appearance === "ghost" &&
					"w-auto rounded-full border border-transparent bg-transparent hover:bg-[var(--fill-weak)] focus-visible:bg-[var(--fill-weak)] data-[state=open]:bg-[var(--fill-weak)]",
				appearance === "chip" &&
					"h-8 w-auto max-w-full gap-1.5 rounded-full border border-[var(--border-light)] bg-card pr-2.5 pl-3 font-medium text-sm shadow-[var(--shadow-subtle)] enabled:hover:border-[var(--border-default)] enabled:hover:bg-[var(--fill-weak)] data-[state=open]:border-[var(--border-default)] data-[state=open]:bg-[var(--fill-weak)]",
				"disabled:cursor-default disabled:border-[var(--border-light)] disabled:bg-[var(--fill-weak)] disabled:text-[var(--text-disabled)] disabled:opacity-100 aria-invalid:border-destructive aria-invalid:focus-visible:border-destructive aria-invalid:hover:border-destructive data-[disabled]:cursor-default data-[disabled]:border-[var(--border-light)] data-[disabled]:bg-[var(--fill-weak)] data-[disabled]:text-[var(--text-disabled)] data-[disabled]:opacity-100 aria-invalid:data-[state=open]:border-destructive",
				className,
			)}
			{...props}
		>
			{children}
			<SelectPrimitive.Icon asChild>
				<ChevronDownIcon
					aria-hidden="true"
					strokeWidth={1.8}
					className="size-4 shrink-0 text-[var(--text-helper)] transition-transform duration-[var(--motion-normal)] ease-out group-disabled:text-[var(--text-disabled)] group-data-[state=open]:rotate-180 group-data-[disabled]:text-[var(--text-disabled)] motion-reduce:transition-none"
				/>
			</SelectPrimitive.Icon>
		</SelectPrimitive.Trigger>
	);
}

function SelectContent({
	className,
	children,
	position = "popper",
	sideOffset = 4,
	collisionPadding = 16,
	...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
	return (
		<SelectPrimitive.Portal>
			<SelectPrimitive.Content
				data-slot="select-content"
				sideOffset={sideOffset}
				collisionPadding={collisionPadding}
				className={cn(
					"data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 relative z-[60] flex max-h-[min(360px,var(--radix-select-content-available-height))] min-w-[max(4.5rem,var(--radix-select-trigger-width))] max-w-[calc(100vw-2rem)] flex-col overflow-hidden border border-[var(--border-light)] bg-[var(--elevated-medium)] p-1 text-popover-foreground shadow-[var(--shadow-popover)] duration-[var(--motion-normal)] ease-out [border-radius:var(--ui-menu-radius)] data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:duration-150 data-[state=closed]:ease-in motion-reduce:animate-none",
					className,
				)}
				position={position}
				{...props}
			>
				<SelectScrollUpButton />
				<SelectPrimitive.Viewport className="flex min-h-0 w-full flex-1 scroll-my-1 flex-col gap-0.5 overflow-y-auto">
					{children}
				</SelectPrimitive.Viewport>
				<SelectScrollDownButton />
			</SelectPrimitive.Content>
		</SelectPrimitive.Portal>
	);
}

function SelectLabel({
	className,
	...props
}: React.ComponentProps<typeof SelectPrimitive.Label>) {
	return (
		<SelectPrimitive.Label
			data-slot="select-label"
			className={cn(
				"px-2 pt-1.5 pb-0.5 font-medium text-muted-foreground text-xs leading-4 tracking-[var(--ui-menu-label-letter-spacing)] [font-family:var(--ui-menu-label-font-family)] [text-transform:var(--ui-menu-label-text-transform)]",
				className,
			)}
			{...props}
		/>
	);
}

function SelectItem({
	className,
	children,
	...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
	return (
		<SelectPrimitive.Item
			data-slot="select-item"
			className={cn(
				"relative flex min-h-9 w-full cursor-default select-none items-center gap-2 py-2 pr-9 pl-2.5 text-foreground leading-5 outline-hidden transition-colors duration-[var(--motion-fast)] [border-radius:var(--ui-menu-item-radius,0.5rem)] [font-family:var(--ui-menu-item-font-family)] [font-size:var(--ui-menu-item-font-size)] [font-weight:var(--ui-menu-item-font-weight)] [overflow-wrap:anywhere] focus:bg-[var(--fill-weak)] data-[state=checked]:data-[highlighted]:bg-[var(--fill-default)] data-[disabled]:pointer-events-none data-[highlighted]:bg-[var(--fill-weak)] data-[state=checked]:bg-[var(--fill-weak)] data-[disabled]:text-[var(--text-disabled)] data-[disabled]:opacity-100 data-[state=checked]:focus:bg-[var(--fill-default)] motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
				className,
			)}
			{...props}
		>
			<span className="absolute right-2 flex size-5 items-center justify-center">
				<SelectPrimitive.ItemIndicator>
					<CheckIcon
						aria-hidden="true"
						strokeWidth={1.8}
						className="size-4 text-foreground"
					/>
				</SelectPrimitive.ItemIndicator>
			</span>
			<SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
		</SelectPrimitive.Item>
	);
}

function SelectSeparator({
	className,
	...props
}: React.ComponentProps<typeof SelectPrimitive.Separator>) {
	return (
		<SelectPrimitive.Separator
			data-slot="select-separator"
			className={cn(
				"pointer-events-none mx-2 my-0.5 h-px bg-[var(--border-light)]",
				className,
			)}
			{...props}
		/>
	);
}

function SelectScrollUpButton({
	className,
	...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
	return (
		<SelectPrimitive.ScrollUpButton
			data-slot="select-scroll-up-button"
			className={cn(
				"flex h-6 cursor-default items-center justify-center text-muted-foreground",
				className,
			)}
			{...props}
		>
			<ChevronUpIcon aria-hidden="true" strokeWidth={1.8} className="size-4" />
		</SelectPrimitive.ScrollUpButton>
	);
}

function SelectScrollDownButton({
	className,
	...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
	return (
		<SelectPrimitive.ScrollDownButton
			data-slot="select-scroll-down-button"
			className={cn(
				"flex h-6 cursor-default items-center justify-center text-muted-foreground",
				className,
			)}
			{...props}
		>
			<ChevronDownIcon
				aria-hidden="true"
				strokeWidth={1.8}
				className="size-4"
			/>
		</SelectPrimitive.ScrollDownButton>
	);
}

export {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectScrollDownButton,
	SelectScrollUpButton,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
};
