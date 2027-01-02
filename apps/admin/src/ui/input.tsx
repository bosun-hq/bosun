import { cn } from "@/lib/utils";
import type * as React from "react";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
	return (
		<input
			type={type}
			data-slot="input"
			className={cn(
				"flex h-[var(--ui-field-min-height)] w-full min-w-0 border border-[var(--border-default)] bg-[var(--elevated-medium)] px-[var(--ui-field-padding-x)] py-[var(--ui-field-padding-y)] outline-none transition-[border-color,box-shadow] duration-[var(--motion-fast)] ease-out [border-radius:var(--ui-field-radius)] [box-shadow:var(--ui-field-shadow)] [color:var(--ui-field-foreground)] [font-family:var(--ui-field-font-family)] [font-size:var(--ui-field-font-size)] [font-weight:var(--ui-field-font-weight)] [line-height:var(--ui-field-line-height)] selection:bg-primary selection:text-primary-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:font-medium file:text-foreground file:text-sm read-only:cursor-default read-only:border-[var(--border-light)] read-only:bg-[var(--fill-weak)] read-only:text-foreground read-only:placeholder:text-[var(--text-helper)] hover:border-[var(--border-hover)] disabled:pointer-events-none disabled:cursor-default disabled:border-[var(--border-light)] disabled:bg-[var(--fill-weak)] disabled:text-[var(--text-disabled)] disabled:opacity-100 disabled:placeholder:text-[var(--text-disabled)] motion-reduce:transition-none placeholder:[color:var(--ui-field-placeholder)] read-only:[box-shadow:none] disabled:[box-shadow:none]",
				"focus-visible:border-[var(--border-focus)] focus-visible:shadow-[0_0_0_2px_var(--background),0_0_0_4px_var(--border-focus)]",
				"aria-invalid:border-destructive aria-invalid:focus-visible:border-destructive aria-invalid:hover:border-destructive",
				type === "number" &&
					"tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
				className,
			)}
			{...props}
		/>
	);
}

export { Input };
