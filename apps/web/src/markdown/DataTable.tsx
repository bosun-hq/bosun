// A table of a message: sorted by a press on a column's head, numbers to the right in even figures, signed numbers in the
// colours of rise and fall, and the first column fixed while the others scroll sideways.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { tableCsv } from "./table-csv.ts";
import { useMessageText } from "./context.ts";
import { FormulaView } from "./formula.tsx";
import type { Span } from "./inline.ts";
import { MessageLink } from "./MessageLink.tsx";
import { splitMath } from "./math.ts";
import { LIMITS, nextSort, sortOrder, toCsv, type TableData } from "./spec.ts";

/** A longer table that arrives complete shows its first rows until it is opened. */
export const TABLE_COLLAPSE_AFTER = 15;
export const TABLE_COLLAPSED_ROWS = 10;

/** Text of a cell, with its formulas drawn. */
function CellText({ text }: { text: string }) {
  const { formulas } = useMessageText();
  return <>{splitMath(text, formulas).map((part, i) => (typeof part === "string" ? part : <FormulaView key={i} formula={part} />))}</>;
}

function CellRuns({ spans, text }: { spans?: Span[] | undefined; text: string }) {
  if (!spans?.some(run => run.code || run.strong || run.em || run.del || run.link)) return <CellText text={text} />;
  return (
    <>
      {spans.map((run, i) => {
        let node: React.ReactNode = <CellText text={run.text} />;
        if (run.code) node = <code>{node}</code>;
        if (run.strong) node = <strong>{node}</strong>;
        if (run.em) node = <em>{node}</em>;
        if (run.del) node = <del>{node}</del>;
        return run.link ? <MessageLink key={i} href={run.link}>{node}</MessageLink> : <React.Fragment key={i}>{node}</React.Fragment>;
      })}
    </>
  );
}

export function DataTable({ table }: { table: TableData }) {
  const { streaming } = useMessageText();
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" }>();
  // A table that was written in front of the reader stays open.
  const [open, setOpen] = useState(streaming);
  const order = useMemo(
    () => (sort && sort.col < table.head.length ? sortOrder(table, sort.col, sort.dir) : table.rows.map((_, i) => i)),
    [table, sort],
  );
  const count = table.rows.length;
  const long = count > TABLE_COLLAPSE_AFTER;
  const shown = long && !open ? order.slice(0, TABLE_COLLAPSED_ROWS) : order;
  const className = (col: number, value?: string) => {
    const names = [];
    const align = table.align[col];
    if (align === "right" || align === "center") names.push(`is-${align}`);
    if (table.numeric[col]) names.push("tabular");
    const sign = value !== undefined && table.signed[col] ? value.trim()[0] : undefined;
    if (sign === "+") names.push("is-up");
    else if (sign && "-−–".includes(sign)) names.push("is-down");
    return names.join(" ") || undefined;
  };
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { tableCsv.set(box.current!, () => toCsv(table)); }, [table]);
  return (
    <div className="md-table" ref={box}>
      <div className="md-table__scroll">
        <table style={{ gridTemplateColumns: `fit-content(220px) repeat(${Math.max(1, table.head.length - 1)}, auto)` }}>
          <thead>
            <tr>
              {table.head.map((head, col) => {
                const dir = sort?.col === col ? sort.dir : undefined;
                return (
                  <th key={col} scope="col" className={className(col)} aria-sort={dir ? (dir === "desc" ? "descending" : "ascending") : "none"}>
                    <button type="button" title="按此列排序" onClick={() => setSort(nextSort(sort, col))}>
                      <span><CellRuns spans={table.headSpans?.[col]} text={head} />{dir ? (dir === "desc" ? " ↓" : " ↑") : ""}</span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map(row => (
              <tr key={row}>
                {table.head.map((_, col) => {
                  const text = table.rows[row]?.[col] ?? "";
                  return <td key={col} className={className(col, text)}><span><CellRuns spans={table.rowSpans?.[row]?.[col]} text={text} /></span></td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {long && (
        <button type="button" className="md-table__more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "收起" : count >= LIMITS.tableRows ? `显示前 ${count} 行（已到上限）` : `显示全部 ${count} 行`}
        </button>
      )}
      {table.note && <small className="md-table__note">{table.note}</small>}
    </div>
  );
}
