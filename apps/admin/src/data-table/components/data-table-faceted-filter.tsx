"use client";

import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandSeparator,
} from "@/ui/command";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/ui/popover";
import { Separator } from "@/ui/separator";
import { cn } from "@/lib/utils";
import type { Column } from "@tanstack/react-table";
import { Check, ChevronDown, ListFilter } from "lucide-react";
import * as React from "react";
import { useDataTableTranslations } from "./data-table-provider";

export interface Option {
	label: string;
	value: string;
	icon?: React.ComponentType<{ className?: string }>;
	count?: number;
}

interface DataTableFacetedFilterProps<TData, TValue> {
	column?: Column<TData, TValue>;
	title?: string;
	options: Option[];
	multiple?: boolean;
}

export function DataTableFacetedFilter<TData, TValue>({
	column,
	title,
	options,
	multiple,
}: DataTableFacetedFilterProps<TData, TValue>) {
	const t = useDataTableTranslations("filter");
	const [open, setOpen] = React.useState(false);

	// Convert title to string for placeholder if it's a React element
	const placeholderText = typeof title === "string" ? title : t("search");

	const columnFilterValue = column?.getFilterValue();
	const selectedValues = new Set(
		Array.isArray(columnFilterValue) ? columnFilterValue : [],
	);

	const onItemSelect = React.useCallback(
		(option: Option, isSelected: boolean) => {
			if (!column) return;

			if (multiple) {
				const newSelectedValues = new Set(selectedValues);
				if (isSelected) {
					newSelectedValues.delete(option.value);
				} else {
					newSelectedValues.add(option.value);
				}
				const filterValues = Array.from(newSelectedValues);
				column.setFilterValue(filterValues.length ? filterValues : undefined);
			} else {
				column.setFilterValue(isSelected ? undefined : [option.value]);
				setOpen(false);
			}
		},
		[column, multiple, selectedValues],
	);

	const onReset = React.useCallback(
		(event?: React.MouseEvent) => {
			event?.stopPropagation();
			column?.setFilterValue(undefined);
		},
		[column],
	);

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="outline"
					className="dt-control ui-toolbar-button group max-w-full gap-1.5 font-normal [--ui-button-outline-bg:var(--elevated-medium)] [--ui-button-radius:var(--dt-control-radius)] data-[state=open]:border-[var(--border-focus)]"
				>
					<ListFilter
						aria-hidden="true"
						strokeWidth={1.8}
						className="size-3.5 text-[var(--text-helper)]"
					/>
					<span className="truncate">{title}</span>
					{selectedValues?.size > 0 && (
						<>
							<Separator
								orientation="vertical"
								className="mx-0.5 data-[orientation=vertical]:h-3.5"
							/>
							<span className="text-muted-foreground text-xs tabular-nums lg:hidden">
								{selectedValues.size}
							</span>
							<div className="hidden items-center gap-1 lg:flex">
								{selectedValues.size > 2 ? (
									<Badge
										variant="secondary"
										className="h-5 px-1.5 font-normal text-xs [border-radius:6px]"
									>
										{selectedValues.size} {t("selected")}
									</Badge>
								) : (
									options
										.filter((option) => selectedValues.has(option.value))
										.map((option) => (
											<Badge
												variant="secondary"
												key={option.value}
												className="h-5 px-1.5 font-normal text-xs [border-radius:6px]"
											>
												{option.label}
											</Badge>
										))
								)}
							</div>
						</>
					)}
					<ChevronDown
						aria-hidden="true"
						strokeWidth={1.8}
						className="ml-0.5 size-3.5 shrink-0 text-[var(--text-helper)] transition-transform duration-[var(--motion-normal)] ease-out group-data-[state=open]:rotate-180 motion-reduce:transition-none"
					/>
				</Button>
			</PopoverTrigger>
			<PopoverContent
				className="w-64 max-w-[calc(100vw-2rem)] p-0"
				align="start"
			>
				<Command>
					<CommandInput placeholder={placeholderText} />
					<CommandList className="max-h-full">
						<CommandEmpty>{t("noResults")}</CommandEmpty>
						<CommandGroup className="dt-scroll max-h-[min(300px,50dvh)] scroll-py-1 overflow-y-auto overflow-x-hidden">
							{options.map((option) => {
								const isSelected = selectedValues.has(option.value);

								return (
									<CommandItem
										key={option.value}
										onSelect={() => onItemSelect(option, isSelected)}
										className={cn(
											isSelected &&
												"bg-[var(--fill-weak)] data-[selected=true]:bg-[var(--fill-default)]",
										)}
									>
										{multiple ? (
											<div
												className={cn(
													"flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
													isSelected
														? "border-primary bg-primary text-primary-foreground"
														: "border-[var(--border-default)] bg-transparent [&_svg]:invisible",
												)}
											>
												<Check
													strokeWidth={2}
													className="size-3 text-primary-foreground"
												/>
											</div>
										) : null}
										{option.icon && <option.icon />}
										<span className="min-w-0 flex-1 truncate">
											{option.label}
										</span>
										{option.count !== undefined && (
											<span className="ml-auto font-mono text-muted-foreground text-xs tabular-nums">
												{option.count}
											</span>
										)}
										{!multiple && isSelected ? (
											<Check
												aria-hidden="true"
												strokeWidth={1.8}
												className="ml-auto size-4 shrink-0 text-foreground"
											/>
										) : null}
									</CommandItem>
								);
							})}
						</CommandGroup>
						{selectedValues.size > 0 && (
							<>
								<CommandSeparator />
								<CommandGroup>
									<CommandItem
										onSelect={() => onReset()}
										className="justify-center text-center text-muted-foreground"
									>
										{t("clearFilters")}
									</CommandItem>
								</CommandGroup>
							</>
						)}
					</CommandList>
				</Command>
			</PopoverContent>
		</Popover>
	);
}
