import { cn } from "@/lib/utils";
import { Slot, Slottable } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

const buttonVariants = cva(
	"inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap tracking-[var(--ui-button-letter-spacing)] outline-none transition-[color,background-color,border-color,box-shadow,opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-snappy)] [border-radius:var(--ui-button-radius)] [border-width:var(--ui-button-border-width)] [box-shadow:var(--ui-button-shadow)] [font-family:var(--ui-button-font-family)] [font-size:var(--ui-button-font-size)] [font-weight:var(--ui-button-font-weight)] [line-height:var(--ui-button-line-height)] [text-transform:var(--ui-button-text-transform)] focus-visible:ring-[var(--ui-control-ring-width)] focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-[var(--ui-button-disabled-opacity,0.55)] aria-invalid:border-destructive aria-invalid:ring-destructive/25 motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
	{
		variants: {
			variant: {
				default:
					"[background:var(--ui-button-default-bg)] [border-color:var(--ui-button-default-border)] [border-width:var(--ui-button-emphasis-border-width)] [box-shadow:var(--ui-button-emphasis-shadow)] [color:var(--ui-button-default-foreground)] hover:translate-x-[var(--ui-button-hover-translate-x)] hover:translate-y-[var(--ui-button-hover-translate-y)] active:translate-x-[var(--ui-button-active-translate-x)] active:translate-y-[var(--ui-button-active-translate-y)] hover:[background:var(--ui-button-default-bg-hover)] hover:[box-shadow:var(--ui-button-emphasis-shadow-hover)] active:[background:var(--ui-button-default-bg-active)] active:[box-shadow:var(--ui-button-shadow-active)]",
				destructive:
					"[background:var(--ui-button-destructive-bg)] [border-color:var(--ui-button-destructive-border)] [border-width:var(--ui-button-emphasis-border-width)] [box-shadow:var(--ui-button-emphasis-shadow)] [color:var(--ui-button-destructive-foreground)] hover:translate-x-[var(--ui-button-hover-translate-x)] hover:translate-y-[var(--ui-button-hover-translate-y)] focus-visible:ring-destructive/30 active:translate-x-[var(--ui-button-active-translate-x)] active:translate-y-[var(--ui-button-active-translate-y)] hover:[background:var(--ui-button-destructive-bg-hover)] hover:[box-shadow:var(--ui-button-emphasis-shadow-hover)] active:[background:var(--ui-button-destructive-bg-active)] active:[box-shadow:var(--ui-button-shadow-active)]",
				outline:
					"[background:var(--ui-button-outline-bg)] [border-color:var(--ui-button-outline-border)] [color:var(--ui-button-outline-foreground)] hover:border-[var(--border-hover)] hover:[background:var(--ui-button-outline-bg-hover)]",
				secondary:
					"border-transparent [background:var(--ui-button-secondary-bg)] [color:var(--ui-button-secondary-foreground)] hover:[background:var(--ui-button-secondary-bg-hover)] active:[background:var(--fill-strong)]",
				ghost:
					"border-transparent bg-transparent [box-shadow:none] [color:var(--ui-button-ghost-foreground)] hover:[background:var(--ui-button-ghost-bg-hover)] hover:[border-color:var(--ui-button-ghost-border-hover)]",
				link: "border-transparent bg-transparent p-0 tracking-[var(--ui-button-link-letter-spacing)] underline-offset-4 [box-shadow:none] [color:var(--ui-button-link-color)] [font-family:var(--ui-button-link-font-family)] [font-size:var(--ui-button-link-font-size)] [font-weight:var(--ui-button-link-font-weight)] [text-decoration:var(--ui-button-link-decoration)] [text-transform:var(--ui-button-link-text-transform)] hover:[color:var(--ui-button-link-hover-color)] hover:[text-decoration:var(--ui-button-link-hover-decoration)]",
			},
			size: {
				"32": "h-8 gap-0.5 px-3 [--ui-button-font-size:0.875rem] [--ui-button-line-height:20px]",
				"36": "h-9 gap-1 px-3.5 [--ui-button-font-size:0.875rem] [--ui-button-line-height:20px]",
				"40": "h-10 gap-1 px-4 [--ui-button-font-size:0.875rem] [--ui-button-line-height:20px]",
				"icon-32": "size-8 gap-0 p-0",
				"icon-36": "size-9 gap-0 p-0",
				default:
					"min-h-[var(--ui-button-min-height)] px-[var(--ui-button-padding-x)] py-[var(--ui-button-padding-y)]",
				sm: "h-8 gap-1.5 px-3 [--ui-button-font-size:0.875rem] has-[>svg]:px-2.5",
				lg: "h-11 px-6 text-sm has-[>svg]:px-4",
				icon: "size-10",
			},
		},
		compoundVariants: [
			{
				variant: "default",
				className:
					"disabled:[background:var(--ui-button-disabled-bg,var(--ui-button-default-bg))] disabled:[border-color:var(--ui-button-disabled-bg,var(--ui-button-default-border))] disabled:[box-shadow:none] disabled:[color:var(--ui-button-disabled-foreground,var(--ui-button-default-foreground))]",
			},
			{
				variant: "destructive",
				className:
					"disabled:[background:var(--ui-button-disabled-bg,var(--ui-button-destructive-bg))] disabled:[border-color:var(--ui-button-disabled-bg,var(--ui-button-destructive-border))] disabled:[box-shadow:none] disabled:[color:var(--ui-button-disabled-foreground,var(--ui-button-destructive-foreground))]",
			},
			{
				variant: "outline",
				className:
					"disabled:[color:var(--ui-button-disabled-foreground,var(--ui-button-outline-foreground))]",
			},
			{
				variant: "secondary",
				className:
					"disabled:[color:var(--ui-button-disabled-foreground,var(--ui-button-secondary-foreground))]",
			},
			{
				variant: "ghost",
				className:
					"disabled:[color:var(--ui-button-disabled-foreground,var(--ui-button-ghost-foreground))]",
			},
			{
				variant: "link",
				className:
					"disabled:[color:var(--ui-button-disabled-foreground,var(--ui-button-link-color))]",
			},
		],
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

type ButtonProps = React.ComponentPropsWithoutRef<"button"> &
	VariantProps<typeof buttonVariants> & {
		asChild?: boolean;
		iconLeft?: React.ReactNode;
		iconRight?: React.ReactNode;
	};

const iconSlotSizes = {
	"32": "size-4",
	"36": "size-4",
	"40": "size-[18px]",
	sm: "size-4",
	default: "size-[18px]",
	lg: "size-5",
} as const;

const iconSlotPadding = {
	"32": "px-2",
	"36": "px-2.5",
	"40": "px-3",
	sm: "px-2",
	default: "px-3",
	lg: "px-4",
} as const;

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
	(
		{
			className,
			variant,
			size,
			asChild = false,
			iconLeft,
			iconRight,
			children,
			...props
		},
		ref,
	) => {
		const Comp = asChild ? Slot : "button";
		const hasIconSlot = iconLeft != null || iconRight != null;
		const iconSize =
			iconSlotSizes[(size ?? "default") as keyof typeof iconSlotSizes] ??
			"size-4";
		const label = hasIconSlot ? (
			<span className="px-1">{children}</span>
		) : (
			children
		);
		const slottableChild =
			asChild &&
			hasIconSlot &&
			React.isValidElement<{ children?: React.ReactNode }>(children)
				? React.cloneElement(
						children,
						undefined,
						<span className="px-1">{children.props.children}</span>,
					)
				: children;
		const renderIcon = (icon: React.ReactNode) =>
			icon != null ? (
				<span
					aria-hidden="true"
					className={cn(
						"inline-flex shrink-0 items-center justify-center [&>svg]:size-full",
						iconSize,
					)}
				>
					{icon}
				</span>
			) : null;

		return (
			<Comp
				ref={ref}
				data-slot="button"
				data-variant={variant ?? "default"}
				className={cn(
					buttonVariants({ variant, size }),
					hasIconSlot &&
						iconSlotPadding[
							(size ?? "default") as keyof typeof iconSlotPadding
						],
					className,
				)}
				{...props}
			>
				{renderIcon(iconLeft)}
				{asChild ? <Slottable>{slottableChild}</Slottable> : label}
				{renderIcon(iconRight)}
			</Comp>
		);
	},
);
Button.displayName = "Button";

export { Button, buttonVariants };
