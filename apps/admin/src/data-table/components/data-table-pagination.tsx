import { Button } from "@/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/ui/select";
import { cn } from "@/lib/utils";
import type { Table } from "@tanstack/react-table";
import {
	ChevronLeft,
	ChevronRight,
	ChevronsLeft,
	ChevronsRight,
} from "lucide-react";
import { useDataTableTranslations } from "./data-table-provider";

interface DataTablePaginationProps<TData>
	extends React.HTMLAttributes<HTMLDivElement> {
	table: Table<TData>;
	pageSizeOptions?: number[];
}

export function DataTablePagination<TData>({
	table,
	pageSizeOptions = [10, 20, 30, 40, 50],
	className,
	...props
}: DataTablePaginationProps<TData>) {
	const t = useDataTableTranslations("pagination");

	const hasSelection = table.getFilteredSelectedRowModel().rows.length > 0;

	return (
		<div
			className={cn(
				"dt-pagination flex w-full min-w-0 flex-wrap items-center justify-between gap-3 px-1 py-3",
				className,
			)}
			{...props}
		>
			<div className="min-w-0 text-muted-foreground text-xs empty:hidden">
				{hasSelection && (
					<span className="inline-flex items-center font-medium text-foreground">
						{t("rowsSelected", {
							count: table.getFilteredSelectedRowModel().rows.length,
							total: table.getFilteredRowModel().rows.length,
						})}
					</span>
				)}
			</div>
			<div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-5 gap-y-3">
				<div className="order-3 flex items-center space-x-2 sm:order-1">
					<p className="whitespace-nowrap text-muted-foreground text-xs">
						{t("rowsPerPage")}
					</p>
					<Select
						value={`${table.getState().pagination.pageSize}`}
						onValueChange={(value) => {
							table.setPageSize(Number(value));
						}}
					>
						<SelectTrigger
							size="sm"
							aria-label={t("rowsPerPage")}
							className="w-[72px] tabular-nums"
						>
							<SelectValue placeholder={table.getState().pagination.pageSize} />
						</SelectTrigger>
						<SelectContent side="top">
							{pageSizeOptions.map((pageSize) => (
								<SelectItem
									key={pageSize}
									value={`${pageSize}`}
									className="tabular-nums"
								>
									{pageSize}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<div className="order-2 flex h-8 items-center justify-center font-normal text-muted-foreground text-xs tabular-nums">
					{t("page", {
						page: table.getState().pagination.pageIndex + 1,
						total: Math.max(1, table.getPageCount()),
					})}
				</div>
				<div className="order-1 flex items-center space-x-1 sm:order-3">
					<Button
						aria-label={t("goToFirstPage")}
						variant="ghost"
						size="icon-32"
						className="hidden lg:flex"
						onClick={() => table.setPageIndex(0)}
						disabled={!table.getCanPreviousPage()}
					>
						<ChevronsLeft className="h-4 w-4" />
					</Button>
					<Button
						aria-label={t("goToPreviousPage")}
						variant="ghost"
						size="icon-32"
						onClick={() => table.previousPage()}
						disabled={!table.getCanPreviousPage()}
					>
						<ChevronLeft className="h-4 w-4" />
					</Button>
					<Button
						aria-label={t("goToNextPage")}
						variant="ghost"
						size="icon-32"
						onClick={() => table.nextPage()}
						disabled={!table.getCanNextPage()}
					>
						<ChevronRight className="h-4 w-4" />
					</Button>
					<Button
						aria-label={t("goToLastPage")}
						variant="ghost"
						size="icon-32"
						className="hidden lg:flex"
						onClick={() =>
							table.setPageIndex(Math.max(0, table.getPageCount() - 1))
						}
						disabled={!table.getCanNextPage()}
					>
						<ChevronsRight className="h-4 w-4" />
					</Button>
				</div>
			</div>
		</div>
	);
}
