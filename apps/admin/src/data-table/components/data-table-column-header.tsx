"use client";

import { Button } from "@/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { Column } from "@tanstack/react-table";
import {
	ChevronDown,
	ChevronsUpDown,
	ChevronUp,
	EyeOff,
	X,
} from "lucide-react";
import { useDataTableTranslations } from "./data-table-provider";

interface DataTableColumnHeaderProps<TData, TValue>
	extends Omit<React.ComponentProps<typeof DropdownMenuTrigger>, "title"> {
	column: Column<TData, TValue>;
	title: React.ReactNode;
}

export function DataTableColumnHeader<TData, TValue>({
	column,
	title,
	className,
	...props
}: DataTableColumnHeaderProps<TData, TValue>) {
	const t = useDataTableTranslations("columnHeader");

	if (!column.getCanSort() && !column.getCanHide()) {
		return <div className={cn(className)}>{title}</div>;
	}

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild {...props}>
				<Button
					variant="ghost"
					size="sm"
					className={cn(
						"-ml-2 h-7 gap-1 px-2 font-semibold text-muted-foreground [--ui-button-font-size:0.75rem] [--ui-button-font-weight:600] [--ui-button-ghost-foreground:var(--muted-foreground)] hover:text-foreground data-[state=open]:bg-[var(--fill-default)] data-[state=open]:text-foreground [&_svg]:size-3.5",
						column.getIsSorted() && "text-foreground",
						className,
					)}
				>
					{title}
					{column.getCanSort() &&
						(column.getIsSorted() === "desc" ? (
							<ChevronDown className="transition-transform" />
						) : column.getIsSorted() === "asc" ? (
							<ChevronUp className="transition-transform" />
						) : (
							<ChevronsUpDown className="transition-transform" />
						))}
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="w-36 p-1">
				{column.getCanSort() && (
					<>
						<DropdownMenuCheckboxItem
							className="relative px-2 py-1.5 pr-8 [&>span:first-child]:right-2 [&>span:first-child]:left-auto [&_svg]:text-muted-foreground"
							checked={column.getIsSorted() === "asc"}
							onClick={() => column.toggleSorting(false)}
						>
							<ChevronUp strokeWidth={1.8} />
							{t("asc")}
						</DropdownMenuCheckboxItem>
						<DropdownMenuCheckboxItem
							className="relative px-2 py-1.5 pr-8 [&>span:first-child]:right-2 [&>span:first-child]:left-auto [&_svg]:text-muted-foreground"
							checked={column.getIsSorted() === "desc"}
							onClick={() => column.toggleSorting(true)}
						>
							<ChevronDown strokeWidth={1.8} />
							{t("desc")}
						</DropdownMenuCheckboxItem>
						{column.getIsSorted() && (
							<DropdownMenuItem
								className="px-2 py-1.5 [&_svg]:text-muted-foreground"
								onClick={() => column.clearSorting()}
							>
								<X strokeWidth={1.8} />
								{t("reset")}
							</DropdownMenuItem>
						)}
					</>
				)}
				{column.getCanHide() && (
					<DropdownMenuCheckboxItem
						className="relative px-2 py-1.5 pr-8 [&>span:first-child]:right-2 [&>span:first-child]:left-auto [&_svg]:text-muted-foreground"
						checked={!column.getIsVisible()}
						onClick={() => column.toggleVisibility(false)}
					>
						<EyeOff strokeWidth={1.8} />
						{t("hide")}
					</DropdownMenuCheckboxItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
