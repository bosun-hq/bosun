"use client";

import { Button } from "@/ui/button";
import { Calendar } from "@/ui/calendar";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/ui/popover";
import { Separator } from "@/ui/separator";
import type { Column } from "@tanstack/react-table";
import { CalendarIcon } from "lucide-react";
import * as React from "react";
import type { DateRange } from "react-day-picker";
import { zhCN } from "react-day-picker/locale";
import { formatDate } from "../lib/format";
import { useDataTableTranslations } from "./data-table-provider";

type DateSelection = Date[] | DateRange;

function getIsDateRange(value: DateSelection): value is DateRange {
	return value && typeof value === "object" && !Array.isArray(value);
}

function parseAsDate(timestamp: number | string | undefined): Date | undefined {
	if (!timestamp) return undefined;
	const numericTimestamp =
		typeof timestamp === "string" ? Number(timestamp) : timestamp;
	const date = new Date(numericTimestamp);
	return !Number.isNaN(date.getTime()) ? date : undefined;
}

function parseColumnFilterValue(value: unknown) {
	if (value === null || value === undefined) {
		return [];
	}

	if (Array.isArray(value)) {
		return value.map((item) => {
			if (typeof item === "number" || typeof item === "string") {
				return item;
			}
			return undefined;
		});
	}

	// The URL holds the two ends of a range as one text.
	if (typeof value === "string") {
		return value.split(",");
	}

	if (typeof value === "number") {
		return [value];
	}

	return [];
}

interface DataTableDateFilterProps<TData> {
	column: Column<TData, unknown>;
	title?: string;
	multiple?: boolean;
}

export function DataTableDateFilter<TData>({
	column,
	title,
	multiple,
}: DataTableDateFilterProps<TData>) {
	const t = useDataTableTranslations("dateFilter");
	const tFilter = useDataTableTranslations("filter");
	const columnFilterValue = column.getFilterValue();

	const selectedDates = React.useMemo<DateSelection>(() => {
		if (!columnFilterValue) {
			return multiple ? { from: undefined, to: undefined } : [];
		}

		if (multiple) {
			const timestamps = parseColumnFilterValue(columnFilterValue);
			return {
				from: parseAsDate(timestamps[0]),
				to: parseAsDate(timestamps[1]),
			};
		}

		const timestamps = parseColumnFilterValue(columnFilterValue);
		const date = parseAsDate(timestamps[0]);
		return date ? [date] : [];
	}, [columnFilterValue, multiple]);

	const onSelect = React.useCallback(
		(date: Date | DateRange | undefined) => {
			if (!date) {
				column.setFilterValue(undefined);
				return;
			}

			if (multiple && !("getTime" in date)) {
				const from = date.from?.getTime();
				const to = date.to?.getTime();
				column.setFilterValue(from || to ? [from, to] : undefined);
			} else if (!multiple && "getTime" in date) {
				column.setFilterValue(date.getTime());
			}
		},
		[column, multiple],
	);

	const onReset = React.useCallback(() => {
		column.setFilterValue(undefined);
	}, [column]);

	const hasValue = React.useMemo(() => {
		if (multiple) {
			if (!getIsDateRange(selectedDates)) return false;
			return selectedDates.from || selectedDates.to;
		}
		if (!Array.isArray(selectedDates)) return false;
		return selectedDates.length > 0;
	}, [multiple, selectedDates]);

	const formatDateRange = React.useCallback((range: DateRange) => {
		if (!range.from && !range.to) return "";
		if (range.from && range.to) {
			return `${formatDate(range.from)} - ${formatDate(range.to)}`;
		}
		return formatDate(range.from ?? range.to);
	}, []);

	const label = React.useMemo(() => {
		if (multiple) {
			if (!getIsDateRange(selectedDates)) return null;

			const hasSelectedDates = selectedDates.from || selectedDates.to;
			const dateText = hasSelectedDates
				? formatDateRange(selectedDates)
				: t("selectDateRange");

			return (
				<span className="flex items-center gap-2">
					<span>{title}</span>
					{hasSelectedDates && (
						<>
							<Separator
								orientation="vertical"
								className="mx-0.5 data-[orientation=vertical]:h-4"
							/>
							<span>{dateText}</span>
						</>
					)}
				</span>
			);
		}

		if (getIsDateRange(selectedDates)) return null;

		const hasSelectedDate = selectedDates.length > 0;
		const dateText = hasSelectedDate
			? formatDate(selectedDates[0])
			: t("selectDate");

		return (
			<span className="flex items-center gap-2">
				<span>{title}</span>
				{hasSelectedDate && (
					<>
						<Separator
							orientation="vertical"
							className="mx-0.5 data-[orientation=vertical]:h-4"
						/>
						<span>{dateText}</span>
					</>
				)}
			</span>
		);
	}, [selectedDates, multiple, formatDateRange, title, t]);

	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					variant="outline"
					className="dt-control ui-toolbar-button font-normal [--ui-button-outline-bg:var(--elevated-medium)] [--ui-button-radius:var(--dt-control-radius)] data-[state=open]:border-[var(--border-focus)]"
				>
					<CalendarIcon
						strokeWidth={1.8}
						className="size-3.5 text-[var(--text-helper)]"
					/>
					{label}
				</Button>
			</PopoverTrigger>
			<PopoverContent className="w-auto p-0" align="start">
				{multiple ? (
					<Calendar
						autoFocus
						captionLayout="dropdown"
						locale={zhCN}
						mode="range"
						selected={
							getIsDateRange(selectedDates)
								? selectedDates
								: { from: undefined, to: undefined }
						}
						onSelect={onSelect}
					/>
				) : (
					<Calendar
						captionLayout="dropdown"
						locale={zhCN}
						mode="single"
						selected={
							!getIsDateRange(selectedDates) ? selectedDates[0] : undefined
						}
						onSelect={onSelect}
					/>
				)}
				{hasValue && (
					<div className="border-[var(--border-light)] border-t p-2">
						<Button
							aria-label={t("clearFilter", { title: title || "" })}
							variant="ghost"
							size="sm"
							className="w-full"
							onClick={onReset}
						>
							{tFilter("clear")}
						</Button>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
