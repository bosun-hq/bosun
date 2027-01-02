"use client";

import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { cn } from "@/lib/utils";
import type { Column, Table } from "@tanstack/react-table";
import { X } from "lucide-react";
import * as React from "react";
import { DataTableDateFilter } from "./data-table-date-filter";
import { DataTableFacetedFilter } from "./data-table-faceted-filter";
import { useDataTableTranslations } from "./data-table-provider";
import { DataTableViewOptions } from "./data-table-view-options";

interface DataTableToolbarProps<TData> extends React.ComponentProps<"div"> {
	table: Table<TData>;
	leading?: React.ReactNode;
}

export function DataTableToolbar<TData>({
	table,
	leading,
	children,
	className,
	...props
}: DataTableToolbarProps<TData>) {
	const t = useDataTableTranslations("toolbar");
	const isFiltered = table.getState().columnFilters.length > 0;

	const columns = React.useMemo(
		() => table.getAllColumns().filter((column) => column.getCanFilter()),
		[table],
	);

	const onReset = React.useCallback(() => {
		table.resetColumnFilters();
	}, [table]);

	return (
		<div
			role="toolbar"
			aria-orientation="horizontal"
			aria-label={t("label")}
			className={cn(
				"flex w-full min-w-0 max-w-full flex-wrap items-start justify-between gap-3",
				className,
			)}
			{...props}
		>
			<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
				{leading}
				{columns.map((column) => (
					<DataTableToolbarFilter key={column.id} column={column} />
				))}
				{isFiltered && (
					<Button
						aria-label={t("resetFilters")}
						variant="ghost"
						className="ui-toolbar-button gap-1.5 text-muted-foreground hover:text-foreground"
						onClick={onReset}
					>
						<X className="h-3.5 w-3.5" />
						{t("reset")}
					</Button>
				)}
			</div>
			<div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
				{children}
				<DataTableViewOptions table={table} align="end" />
			</div>
		</div>
	);
}
export function createTextFilterDraftHandlers({
	isComposingRef,
	lastSentValueRef,
	setDraft,
	onCommit,
}: {
	isComposingRef: { current: boolean };
	lastSentValueRef: { current: string };
	setDraft: (value: string) => void;
	onCommit: (value: string) => void;
}) {
	const commitValue = (nextValue: string) => {
		if (nextValue === lastSentValueRef.current) return;
		lastSentValueRef.current = nextValue;
		onCommit(nextValue);
	};

	return {
		onChange(nextValue: string) {
			setDraft(nextValue);
			if (!isComposingRef.current) {
				commitValue(nextValue);
			}
		},
		onCompositionStart() {
			isComposingRef.current = true;
		},
		onCompositionEnd(nextValue: string) {
			isComposingRef.current = false;
			setDraft(nextValue);
			commitValue(nextValue);
		},
		onBlur(nextValue: string) {
			if (!isComposingRef.current) return;
			isComposingRef.current = false;
			setDraft(nextValue);
			commitValue(nextValue);
		},
		syncExternal(externalValue: string) {
			if (isComposingRef.current) return;
			if (externalValue === lastSentValueRef.current) return;
			lastSentValueRef.current = externalValue;
			setDraft(externalValue);
		},
	};
}

interface DataTableTextFilterInputProps<TData> {
	column: Column<TData>;
	type?: "text" | "number";
	inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
	placeholder?: string;
	ariaLabel: string;
	className?: string;
}

function DataTableTextFilterInput<TData>({
	column,
	type = "text",
	inputMode,
	placeholder,
	ariaLabel,
	className,
}: DataTableTextFilterInputProps<TData>) {
	const rawExternalValue = column.getFilterValue();
	const externalValue =
		typeof rawExternalValue === "string"
			? rawExternalValue
			: typeof rawExternalValue === "number"
				? String(rawExternalValue)
				: "";

	const [draft, setDraft] = React.useState(externalValue);
	const isComposingRef = React.useRef(false);
	const lastSentValueRef = React.useRef(externalValue);

	const handlers = React.useMemo(
		() =>
			createTextFilterDraftHandlers({
				isComposingRef,
				lastSentValueRef,
				setDraft,
				onCommit: (nextValue) => column.setFilterValue(nextValue),
			}),
		[column],
	);

	React.useEffect(() => {
		handlers.syncExternal(externalValue);
	}, [externalValue, handlers]);

	return (
		<Input
			aria-label={ariaLabel}
			type={type}
			inputMode={inputMode}
			placeholder={placeholder}
			value={draft}
			onChange={(event) => handlers.onChange(event.target.value)}
			onCompositionStart={() => handlers.onCompositionStart()}
			onCompositionEnd={(event) =>
				handlers.onCompositionEnd(event.currentTarget.value)
			}
			onBlur={(event) => handlers.onBlur(event.currentTarget.value)}
			className={className}
		/>
	);
}

interface DataTableToolbarFilterProps<TData> {
	column: Column<TData>;
}

function DataTableToolbarFilter<TData>({
	column,
}: DataTableToolbarFilterProps<TData>) {
	const columnMeta = column.columnDef.meta;

	if (!columnMeta?.variant) return null;

	switch (columnMeta.variant) {
		case "text":
			return (
				<DataTableTextFilterInput
					column={column}
					ariaLabel={columnMeta.label ?? column.id}
					placeholder={columnMeta.placeholder ?? columnMeta.label}
					className="dt-control ui-toolbar-control min-w-32 max-w-56"
				/>
			);

		case "number":
			return (
				<div className="relative">
					<DataTableTextFilterInput
						column={column}
						type="number"
						inputMode="numeric"
						ariaLabel={columnMeta.label ?? column.id}
						placeholder={columnMeta.placeholder ?? columnMeta.label}
						className={cn(
							"dt-control ui-toolbar-control min-w-24 max-w-32",
							columnMeta.unit && "pr-9",
						)}
					/>
					{columnMeta.unit && (
						<span className="dt-unit-badge absolute top-1/2 right-2 -translate-y-1/2 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
							{columnMeta.unit}
						</span>
					)}
				</div>
			);

		case "date":
		case "dateRange":
			return (
				<DataTableDateFilter
					column={column}
					title={columnMeta.label ?? column.id}
					multiple={columnMeta.variant === "dateRange"}
				/>
			);

		case "select":
		case "multiSelect":
			return (
				<DataTableFacetedFilter
					column={column}
					title={columnMeta.label ?? column.id}
					options={columnMeta.options ?? []}
					multiple={columnMeta.variant === "multiSelect"}
				/>
			);

		default:
			return null;
	}
}
