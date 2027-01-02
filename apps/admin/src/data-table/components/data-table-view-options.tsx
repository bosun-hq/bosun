"use client";

import { Button } from "@/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/ui/command";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/ui/popover";
import { cn } from "@/lib/utils";
import type { Table } from "@tanstack/react-table";
import { Check, Settings2 } from "lucide-react";
import * as React from "react";
import { useDataTableTranslations } from "./data-table-provider";

interface DataTableViewOptionsProps<TData>
	extends React.ComponentProps<typeof PopoverContent> {
	table: Table<TData>;
}

export function DataTableViewOptions<TData>({
	table,
	...props
}: DataTableViewOptionsProps<TData>) {
	const t = useDataTableTranslations("viewOptions");
	const columns = React.useMemo(
		() =>
			table
				.getAllColumns()
				.filter(
					(column) =>
						typeof column.accessorFn !== "undefined" && column.getCanHide(),
				),
		[table],
	);

	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					aria-label={t("toggleColumns")}
					role="combobox"
					variant="ghost"
					size="36"
					iconLeft={<Settings2 strokeWidth={1.8} />}
					className="ml-auto text-muted-foreground hover:text-foreground"
				>
					<span className="hidden sm:inline">{t("view")}</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent className="w-48 p-0" {...props}>
				<Command>
					<CommandInput placeholder={t("searchColumns")} className="text-sm" />
					<CommandList>
						<CommandEmpty>{t("noColumnsFound")}</CommandEmpty>
						<CommandGroup>
							{columns.map((column) => (
								<CommandItem
									key={column.id}
									onSelect={() =>
										column.toggleVisibility(!column.getIsVisible())
									}
									className={cn(
										column.getIsVisible() &&
											"bg-[var(--fill-weak)] data-[selected=true]:bg-[var(--fill-default)]",
									)}
								>
									<span className="truncate">
										{column.columnDef.meta?.label ?? column.id}
									</span>
									<Check
										strokeWidth={1.8}
										className={cn(
											"ml-auto size-4 shrink-0 text-foreground",
											column.getIsVisible() ? "opacity-100" : "opacity-0",
										)}
									/>
								</CommandItem>
							))}
						</CommandGroup>
					</CommandList>
				</Command>
			</PopoverContent>
		</Popover>
	);
}
