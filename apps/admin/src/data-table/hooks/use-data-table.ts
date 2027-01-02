"use client";

import {
	type ColumnFiltersState,
	type ColumnPinningState,
	getCoreRowModel,
	getFacetedMinMaxValues,
	getFacetedRowModel,
	getFacetedUniqueValues,
	getFilteredRowModel,
	getPaginationRowModel,
	getSortedRowModel,
	type PaginationState,
	type RowSelectionState,
	type SortingState,
	type TableOptions,
	type TableState,
	type Updater,
	useReactTable,
	type VisibilityState,
} from "@tanstack/react-table";
import {
	parseAsArrayOf,
	parseAsInteger,
	parseAsString,
	type SingleParser,
	type UseQueryStateOptions,
	useQueryState,
	useQueryStates,
} from "nuqs";
import * as React from "react";
import { getSortingStateParser } from "../lib/parsers";
import type { ExtendedColumnSort, QueryKeys } from "../types";
import { useDebouncedCallback } from "./use-debounced-callback";

const PAGE_KEY = "page";
const PER_PAGE_KEY = "perPage";
const SORT_KEY = "sort";
const FILTERS_KEY = "filters";
const JOIN_OPERATOR_KEY = "joinOperator";
const ARRAY_SEPARATOR = ",";
const DEBOUNCE_MS = 300;
const THROTTLE_MS = 50;

export function buildFilterUpdates(
	next: ColumnFiltersState,
	filterableColumnMap: Map<string, { meta?: { options?: unknown[] } }>,
): Record<string, string | string[] | null> {
	const nextById = new Map(next.map((filter) => [filter.id, filter.value]));
	const filterUpdates: Record<string, string | string[] | null> = {};

	for (const [id, column] of filterableColumnMap) {
		const raw = nextById.get(id) as string | string[] | undefined;
		if (raw === undefined) {
			filterUpdates[id] = null;
		} else if (column.meta?.options) {
			filterUpdates[id] = Array.isArray(raw)
				? raw.length > 0
					? raw
					: null
				: raw
					? [raw]
					: null;
		} else {
			const str = Array.isArray(raw) ? raw.join(ARRAY_SEPARATOR) : raw;
			filterUpdates[id] = str.length > 0 ? str : null;
		}
	}

	return filterUpdates;
}

export function consumePendingFilterSignature(
	pendingQueue: string[],
	incomingSignature: string,
): boolean {
	const matchedIndex = pendingQueue.indexOf(incomingSignature);
	if (matchedIndex === -1) return false;
	pendingQueue.splice(0, matchedIndex + 1);
	return true;
}

interface UseDataTableProps<TData>
	extends Omit<
			TableOptions<TData>,
			| "state"
			| "pageCount"
			| "getCoreRowModel"
			| "manualFiltering"
			| "manualPagination"
			| "manualSorting"
		>,
		Required<Pick<TableOptions<TData>, "pageCount">> {
	initialState?: Omit<Partial<TableState>, "sorting"> & {
		sorting?: ExtendedColumnSort<TData>[];
	};
	queryKeys?: Partial<QueryKeys>;
	history?: "push" | "replace";
	debounceMs?: number;
	throttleMs?: number;
	clearOnDefault?: boolean;
	enableAdvancedFilter?: boolean;
	scroll?: boolean;
	shallow?: boolean;
	startTransition?: React.TransitionStartFunction;
}

export function useDataTable<TData>(props: UseDataTableProps<TData>) {
	const {
		columns,
		pageCount = -1,
		initialState,
		queryKeys,
		history = "replace",
		debounceMs = DEBOUNCE_MS,
		throttleMs = THROTTLE_MS,
		clearOnDefault = false,
		enableAdvancedFilter = false,
		scroll = false,
		shallow = true,
		startTransition,
		...tableProps
	} = props;
	const pageKey = queryKeys?.page ?? PAGE_KEY;
	const perPageKey = queryKeys?.perPage ?? PER_PAGE_KEY;
	const sortKey = queryKeys?.sort ?? SORT_KEY;
	const filtersKey = queryKeys?.filters ?? FILTERS_KEY;
	const joinOperatorKey = queryKeys?.joinOperator ?? JOIN_OPERATOR_KEY;

	const queryStateOptions = React.useMemo<
		Omit<UseQueryStateOptions<string>, "parse">
	>(
		() => ({
			history,
			scroll,
			shallow,
			throttleMs,
			clearOnDefault,
			startTransition,
		}),
		[history, scroll, shallow, throttleMs, clearOnDefault, startTransition],
	);

	const [rowSelection, setRowSelection] = React.useState<RowSelectionState>(
		initialState?.rowSelection ?? {},
	);
	const [columnPinning, setColumnPinning] = React.useState<ColumnPinningState>(
		initialState?.columnPinning ?? {},
	);
	const [columnVisibility, setColumnVisibility] =
		React.useState<VisibilityState>(initialState?.columnVisibility ?? {});

	const [page, setPage] = useQueryState(
		pageKey,
		parseAsInteger.withOptions(queryStateOptions).withDefault(1),
	);
	const [perPage, setPerPage] = useQueryState(
		perPageKey,
		parseAsInteger
			.withOptions(queryStateOptions)
			.withDefault(initialState?.pagination?.pageSize ?? 10),
	);

	const pagination: PaginationState = React.useMemo(() => {
		return {
			pageIndex: page - 1, // zero-based index -> one-based index
			pageSize: perPage,
		};
	}, [page, perPage]);

	const onPaginationChange = React.useCallback(
		(updaterOrValue: Updater<PaginationState>) => {
			if (typeof updaterOrValue === "function") {
				const newPagination = updaterOrValue(pagination);
				void setPage(newPagination.pageIndex + 1);
				void setPerPage(newPagination.pageSize);
			} else {
				void setPage(updaterOrValue.pageIndex + 1);
				void setPerPage(updaterOrValue.pageSize);
			}
		},
		[pagination, setPage, setPerPage],
	);

	const columnIds = React.useMemo(() => {
		return new Set(
			columns.map((column) => column.id).filter(Boolean) as string[],
		);
	}, [columns]);

	const [sorting, setSorting] = useQueryState(
		sortKey,
		getSortingStateParser<TData>(columnIds)
			.withOptions(queryStateOptions)
			.withDefault(initialState?.sorting ?? []),
	);

	const onSortingChange = React.useCallback(
		(updaterOrValue: Updater<SortingState>) => {
			if (typeof updaterOrValue === "function") {
				const newSorting = updaterOrValue(sorting);
				setSorting(newSorting as ExtendedColumnSort<TData>[]);
			} else {
				setSorting(updaterOrValue as ExtendedColumnSort<TData>[]);
			}
		},
		[sorting, setSorting],
	);

	const filterableColumns = React.useMemo(() => {
		if (enableAdvancedFilter) return [];

		return columns.filter((column) => column.enableColumnFilter);
	}, [columns, enableAdvancedFilter]);

	const filterParsers = React.useMemo(() => {
		if (enableAdvancedFilter) return {};

		return filterableColumns.reduce<
			Record<string, SingleParser<string> | SingleParser<string[]>>
		>((acc, column) => {
			if (!column.id) return acc;
			if (column.meta?.options) {
				acc[column.id] = parseAsArrayOf(
					parseAsString,
					ARRAY_SEPARATOR,
				).withOptions(queryStateOptions);
			} else {
				acc[column.id] = parseAsString.withOptions(queryStateOptions);
			}
			return acc;
		}, {});
	}, [filterableColumns, queryStateOptions, enableAdvancedFilter]);

	const [filterValues, setFilterValues] = useQueryStates(filterParsers);

	const filterableColumnMap = React.useMemo(
		() =>
			new Map(
				filterableColumns
					.filter((column) => Boolean(column.id))
					.map((column) => [column.id as string, column]),
			),
		[filterableColumns],
	);

	const serializeFilterRecord = React.useCallback(
		(values: Record<string, string | string[] | null | undefined>) =>
			Object.keys(values)
				.sort()
				.map((key) => {
					const val = values[key];
					if (val === null || val === undefined) return `${key}=`;
					return `${key}=${Array.isArray(val) ? val.join(ARRAY_SEPARATOR) : val}`;
				})
				.join("&"),
		[],
	);

	const urlFilterSignature = React.useMemo(
		() => serializeFilterRecord(filterValues),
		[filterValues, serializeFilterRecord],
	);
	const lastSyncedUrlSignatureRef = React.useRef(urlFilterSignature);
	const pendingCommittedSignaturesRef = React.useRef<string[]>([]);

	const debouncedSetFilterValues = useDebouncedCallback(
		(values: Record<string, string | string[] | null>) => {
			const merged = { ...filterValues, ...values };
			const nextSignature = serializeFilterRecord(merged);
			if (
				nextSignature === lastSyncedUrlSignatureRef.current &&
				pendingCommittedSignaturesRef.current.length === 0
			) {
				return;
			}
			pendingCommittedSignaturesRef.current.push(nextSignature);
			if (pendingCommittedSignaturesRef.current.length > 20) {
				pendingCommittedSignaturesRef.current.shift();
			}
			if (page !== 1) {
				void setPage(1);
			}
			void setFilterValues(values);
		},
		debounceMs,
	);

	const initialColumnFilters: ColumnFiltersState = React.useMemo(() => {
		if (enableAdvancedFilter) return [];

		const filtersFromUrl = Object.entries(
			filterValues,
		).reduce<ColumnFiltersState>((filters, [key, value]) => {
			if (value !== null) {
				const column = filterableColumnMap.get(key);
				const isOptionFilter = Boolean(column?.meta?.options);
				const processedValue = isOptionFilter
					? Array.isArray(value)
						? value
						: [value]
					: Array.isArray(value)
						? value.join(ARRAY_SEPARATOR)
						: value;

				filters.push({
					id: key,
					value: processedValue,
				});
			}
			return filters;
		}, []);

		// 如果 URL 中没有筛选值，使用 initialState 中的默认值
		if (filtersFromUrl.length === 0 && initialState?.columnFilters) {
			return initialState.columnFilters;
		}

		return filtersFromUrl;
	}, [
		filterValues,
		filterableColumnMap,
		enableAdvancedFilter,
		initialState?.columnFilters,
	]);

	const [columnFilters, setColumnFilters] =
		React.useState<ColumnFiltersState>(initialColumnFilters);
	const columnFiltersRef = React.useRef(columnFilters);

	React.useEffect(() => {
		columnFiltersRef.current = columnFilters;
	}, [columnFilters]);

	React.useEffect(() => {
		if (enableAdvancedFilter) return;
		if (urlFilterSignature === lastSyncedUrlSignatureRef.current) return;
		lastSyncedUrlSignatureRef.current = urlFilterSignature;

		if (
			consumePendingFilterSignature(
				pendingCommittedSignaturesRef.current,
				urlFilterSignature,
			)
		) {
			return;
		}

		debouncedSetFilterValues.cancel();
		pendingCommittedSignaturesRef.current = [];
		columnFiltersRef.current = initialColumnFilters;
		setColumnFilters(initialColumnFilters);
	}, [
		urlFilterSignature,
		initialColumnFilters,
		enableAdvancedFilter,
		debouncedSetFilterValues,
	]);

	const onColumnFiltersChange = React.useCallback(
		(updaterOrValue: Updater<ColumnFiltersState>) => {
			if (enableAdvancedFilter) return;

			const prev = columnFiltersRef.current;
			const next =
				typeof updaterOrValue === "function"
					? updaterOrValue(prev)
					: updaterOrValue;

			columnFiltersRef.current = next;
			setColumnFilters(next);

			const filterUpdates = buildFilterUpdates(next, filterableColumnMap);

			debouncedSetFilterValues(filterUpdates);
		},
		[debouncedSetFilterValues, filterableColumnMap, enableAdvancedFilter],
	);

	const table = useReactTable({
		...tableProps,
		columns,
		initialState,
		pageCount,
		state: {
			columnPinning,
			pagination,
			sorting,
			columnVisibility,
			rowSelection,
			columnFilters,
		},
		defaultColumn: {
			...tableProps.defaultColumn,
			enableColumnFilter: false,
		},
		enableRowSelection: true,
		onColumnPinningChange: setColumnPinning,
		onRowSelectionChange: setRowSelection,
		onPaginationChange,
		onSortingChange,
		onColumnFiltersChange,
		onColumnVisibilityChange: setColumnVisibility,
		getCoreRowModel: getCoreRowModel(),
		getFilteredRowModel: getFilteredRowModel(),
		getPaginationRowModel: getPaginationRowModel(),
		getSortedRowModel: getSortedRowModel(),
		getFacetedRowModel: getFacetedRowModel(),
		getFacetedUniqueValues: getFacetedUniqueValues(),
		getFacetedMinMaxValues: getFacetedMinMaxValues(),
		manualPagination: true,
		manualSorting: true,
		manualFiltering: true,
		meta: {
			...tableProps.meta,
			queryKeys: {
				page: pageKey,
				perPage: perPageKey,
				sort: sortKey,
				filters: filtersKey,
				joinOperator: joinOperatorKey,
			},
		},
	});

	// `useReactTable` returns one mutable instance for its whole life, so anything
	// memoized on `table` (React Compiler does this to `<DataTable table={table}>`
	// in production builds) would never re-render on expand, paging or new data.
	// Hand out a new reference exactly when what the table shows has changed. The
	// view delegates to the instance, so methods and options stay live.
	const state = table.getState();
	const { meta } = tableProps;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the extra dependencies are the change signal
	const tableView = React.useMemo(
		() => Object.create(table) as typeof table,
		[
			table,
			tableProps.data,
			columns,
			pageCount,
			tableProps.rowCount,
			meta,
			state.columnFilters,
			state.columnOrder,
			state.columnPinning,
			state.columnSizing,
			state.columnSizingInfo,
			state.columnVisibility,
			state.expanded,
			state.globalFilter,
			state.grouping,
			state.pagination,
			state.rowPinning,
			state.rowSelection,
			state.sorting,
		],
	);

	return { table: tableView, shallow, debounceMs, throttleMs };
}
