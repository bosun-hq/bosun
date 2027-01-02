import { Skeleton } from "@/ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/ui/table";
import { cn } from "@/lib/utils";
import {
	type Column,
	type ColumnPinningState,
	type ColumnSizingState,
	flexRender,
	type Row,
	type Table as TanstackTable,
} from "@tanstack/react-table";
import * as React from "react";
import { getCommonPinningStyles } from "../lib/utils";
import { DataTablePagination } from "./data-table-pagination";
import { useDataTableTranslations } from "./data-table-provider";

const SKELETON_WIDTH_CLASSES = [
	"w-3/4",
	"w-2/3",
	"w-4/5",
	"w-1/2",
	"w-3/5",
] as const;

interface DataTableProps<TData> extends React.ComponentProps<"div"> {
	table: TanstackTable<TData>;
	actionBar?: React.ReactNode;
	showPagination?: boolean;
	isLoading?: boolean;
	isFetching?: boolean;
	skeletonRowCount?: number;
}

interface DataTableRowProps<TData> {
	row: Row<TData>;
	/** Not read by the row: these and the flags below are its change signal. */
	columns: Column<TData>[];
	columnPinning: ColumnPinningState;
	columnSizing: ColumnSizingState;
	isExpanded: boolean;
	isSelected: boolean;
	isSomeSelected: boolean;
}

function DataTableRowContent<TData>({
	row,
	isSelected,
}: DataTableRowProps<TData>) {
	return (
		<TableRow
			data-state={isSelected && "selected"}
			data-depth={row.depth > 0 ? row.depth : undefined}
			className="dt-row"
		>
			{row.getVisibleCells().map((cell) => {
				const isPinned = cell.column.getIsPinned();
				const pinnedEdge =
					isPinned === "left" && cell.column.getIsLastColumn("left")
						? "left"
						: isPinned === "right" && cell.column.getIsFirstColumn("right")
							? "right"
							: undefined;

				return (
					<TableCell
						key={cell.id}
						data-pinned={isPinned || undefined}
						data-pinned-edge={pinnedEdge}
						className={cn(
							"h-[52px] px-3 py-2 leading-5 first:pl-4 last:pr-4",
							isPinned && "overflow-hidden",
						)}
						style={{
							...getCommonPinningStyles({
								column: cell.column,
							}),
						}}
					>
						{flexRender(cell.column.columnDef.cell, cell.getContext())}
					</TableCell>
				);
			})}
		</TableRow>
	);
}

/**
 * A refetch rebuilds every Row object even when nothing changed, so compare the
 * record behind the row (React Query keeps unchanged records identical).
 */
function isSameRow<TData>(
	prev: DataTableRowProps<TData>,
	next: DataTableRowProps<TData>,
) {
	return (
		prev.columns === next.columns &&
		prev.columnPinning === next.columnPinning &&
		prev.columnSizing === next.columnSizing &&
		prev.isExpanded === next.isExpanded &&
		prev.isSelected === next.isSelected &&
		prev.isSomeSelected === next.isSomeSelected &&
		(prev.row === next.row ||
			(prev.row.original === next.row.original &&
				prev.row.id === next.row.id &&
				prev.row.index === next.row.index &&
				prev.row.depth === next.row.depth))
	);
}

/** Expanding one row or refreshing the list only renders the rows that changed. */
const DataTableRow = React.memo(
	DataTableRowContent,
	isSameRow,
) as typeof DataTableRowContent;

export function DataTable<TData>({
	table,
	actionBar,
	children,
	className,
	showPagination = true,
	isLoading = false,
	isFetching = false,
	skeletonRowCount,
	"aria-busy": ariaBusy,
	...props
}: DataTableProps<TData>) {
	const t = useDataTableTranslations();
	const visibleLeafColumns = table.getVisibleLeafColumns();
	const visibleColumnCount = visibleLeafColumns.length;
	const { columnPinning, columnSizing, pagination } = table.getState();
	const rows = table.getRowModel().rows;
	const showInitialSkeleton = Boolean(isLoading) && rows.length === 0;
	const showRefetchBar =
		Boolean(isFetching || isLoading) && !showInitialSkeleton;
	const isBusy = Boolean(isLoading || isFetching);
	const resolvedSkeletonRowCount =
		skeletonRowCount ?? Math.min(8, Math.max(4, pagination.pageSize || 8));
	const hasExplicitColumnSizing = visibleLeafColumns.some(
		(column) =>
			column.columnDef.size !== undefined ||
			column.columnDef.minSize !== undefined ||
			column.columnDef.maxSize !== undefined ||
			Boolean(column.getIsPinned()),
	);
	const tableMinWidth = hasExplicitColumnSizing
		? `${table.getTotalSize()}px`
		: undefined;
	const tableStyle = hasExplicitColumnSizing
		? { width: "100%", minWidth: tableMinWidth }
		: undefined;

	const scrollRef = React.useRef<HTMLDivElement>(null);
	const [scrollEdges, setScrollEdges] = React.useState({
		left: false,
		right: false,
	});

	React.useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;

		const update = () => {
			const left = el.scrollLeft > 1;
			const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
			setScrollEdges((prev) =>
				prev.left === left && prev.right === right ? prev : { left, right },
			);
		};

		update();
		el.addEventListener("scroll", update, { passive: true });
		const observer =
			typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
		observer?.observe(el);
		const tableEl = el.firstElementChild;
		if (tableEl) observer?.observe(tableEl);

		return () => {
			el.removeEventListener("scroll", update);
			observer?.disconnect();
		};
	}, [tableMinWidth, visibleColumnCount]);

	return (
		<div
			data-slot="data-table"
			aria-busy={ariaBusy ?? (isBusy ? true : undefined)}
			className={cn("flex w-full min-w-0 max-w-full flex-col gap-3", className)}
			{...props}
		>
			{children}
			<div
				data-slot="data-table-shell"
				className="dt-shell relative w-full min-w-0"
			>
				{showRefetchBar && (
					<output
						data-slot="data-table-loading-bar"
						aria-label={t("loading")}
						className="dt-loading-bar block"
					>
						<div className="dt-loading-bar-indicator" />
						<span className="sr-only">{t("loading")}</span>
					</output>
				)}
				<div
					ref={scrollRef}
					data-scrolled-left={scrollEdges.left ? "true" : undefined}
					data-scrolled-right={scrollEdges.right ? "true" : undefined}
					className="dt-scroll relative w-full min-w-0 max-w-full overflow-x-auto overflow-y-hidden overscroll-x-contain p-0"
				>
					<Table
						className={cn(hasExplicitColumnSizing && "table-fixed")}
						style={tableStyle}
					>
						<TableHeader className="dt-header">
							{table.getHeaderGroups().map((headerGroup) => (
								<TableRow key={headerGroup.id} className="dt-row">
									{headerGroup.headers.map((header) => {
										const isPinned = header.column.getIsPinned();
										const pinnedEdge =
											isPinned === "left" &&
											header.column.getIsLastColumn("left")
												? "left"
												: isPinned === "right" &&
														header.column.getIsFirstColumn("right")
													? "right"
													: undefined;

										return (
											<TableHead
												key={header.id}
												colSpan={header.colSpan}
												data-pinned={isPinned || undefined}
												data-pinned-edge={pinnedEdge}
												className={cn(
													"dt-header-cell dt-label h-9 px-3 text-xs leading-4 first:pl-4 last:pr-4",
													isPinned && "overflow-hidden",
												)}
												style={{
													...getCommonPinningStyles({
														column: header.column,
														isHeader: true,
													}),
												}}
											>
												{header.isPlaceholder
													? null
													: flexRender(
															header.column.columnDef.header,
															header.getContext(),
														)}
											</TableHead>
										);
									})}
								</TableRow>
							))}
						</TableHeader>
						<TableBody
							className={cn(
								"transition-opacity duration-[var(--motion-fast)] motion-reduce:transition-none",
								showRefetchBar && "opacity-60",
							)}
						>
							{rows.length > 0
								? rows.map((row) => (
										<DataTableRow
											key={row.id}
											row={row}
											columns={visibleLeafColumns}
											columnPinning={columnPinning}
											columnSizing={columnSizing}
											isExpanded={row.getIsExpanded()}
											isSelected={row.getIsSelected()}
											isSomeSelected={row.getIsSomeSelected()}
										/>
									))
								: showInitialSkeleton
									? Array.from(
											{ length: resolvedSkeletonRowCount },
											(_, rowIndex) => (
												<TableRow
													key={`skeleton-row-${rowIndex + 1}`}
													data-slot="data-table-skeleton-row"
													aria-hidden="true"
													className="dt-row pointer-events-none"
												>
													{visibleLeafColumns.map((column, colIndex) => {
														const isPinned = column.getIsPinned();
														const pinnedEdge =
															isPinned === "left" &&
															column.getIsLastColumn("left")
																? "left"
																: isPinned === "right" &&
																		column.getIsFirstColumn("right")
																	? "right"
																	: undefined;
														const widthClass =
															(column.columnDef.size ?? 160) <= 104
																? "w-10"
																: SKELETON_WIDTH_CLASSES[
																		(rowIndex + colIndex) %
																			SKELETON_WIDTH_CLASSES.length
																	];

														return (
															<TableCell
																key={`skeleton-cell-${rowIndex + 1}-${column.id}`}
																data-pinned={isPinned || undefined}
																data-pinned-edge={pinnedEdge}
																className={cn(
																	"h-[52px] px-3 py-2 first:pl-4 last:pr-4",
																	isPinned && "overflow-hidden",
																)}
																style={{
																	...getCommonPinningStyles({
																		column,
																	}),
																}}
															>
																<Skeleton
																	className={cn("h-3.5 rounded-md", widthClass)}
																/>
															</TableCell>
														);
													})}
												</TableRow>
											),
										)
									: null}
						</TableBody>
					</Table>
				</div>
				{showInitialSkeleton && (
					<output className="sr-only" aria-live="polite">
						{t("loading")}
					</output>
				)}
				{!showInitialSkeleton && rows.length === 0 && (
					<div className="flex flex-col items-center justify-center gap-2 py-12">
						<div className="dt-empty-icon flex h-11 w-11 items-center justify-center rounded-full bg-[var(--fill-weak)]">
							<svg
								aria-hidden="true"
								className="h-5 w-5 text-muted-foreground"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
								strokeWidth={1.8}
							>
								<path
									strokeLinecap="round"
									strokeLinejoin="round"
									d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4"
								/>
							</svg>
						</div>
						<p className="text-muted-foreground text-sm">{t("noResults")}</p>
					</div>
				)}
				{showPagination && (
					<div className="border-[var(--border-light)] border-t">
						<DataTablePagination table={table} />
					</div>
				)}
			</div>
			{actionBar &&
				table.getFilteredSelectedRowModel().rows.length > 0 &&
				actionBar}
		</div>
	);
}
