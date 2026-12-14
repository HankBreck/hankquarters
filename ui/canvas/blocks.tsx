import { memo, useState } from "react";
import type { RenderedBlock } from "../../server/canvas/blocks.ts";
import { RowKind } from "../../server/diff/rows.ts";
import { Markdown } from "../notes/markdown.tsx";
import { Chart, chartTable } from "./Chart.tsx";

type Cell = string | number | boolean | null;

const TABLE_PAGE = 200;

/** Renders one block. Memoized on updated_at, so a patch re-renders only the block it changed. */
export const BlockBody = memo(
  function BlockBody({ block, asTable, onCheck }: { block: RenderedBlock; asTable: boolean; onCheck: (item: string, done: boolean) => void }) {
    switch (block.type) {
      case "markdown":
        return (
          <div className="md">
            <Markdown source={block.text} />
          </div>
        );
      case "callout":
        return (
          <div className={`callout callout-${block.tone}`}>
            <span className="callout-icon" aria-label={block.tone}>
              {{ info: "i", success: "✓", warning: "!", danger: "×" }[block.tone]}
            </span>
            <div className="md">
              <Markdown source={block.text} />
            </div>
          </div>
        );
      case "code":
        return (
          <pre className="code-block">
            {block.language && <span className="code-lang">{block.language}</span>}
            <code dangerouslySetInnerHTML={{ __html: block.html!.join("\n") }} />
          </pre>
        );
      case "diff":
        return (
          <div className="diff-block">
            {block.diff_rows!.map(([kind, oldNo, newNo, html], i) => (
              <div key={i} className={`d-row d-${kind}`}>
                {kind === RowKind.File || kind === RowKind.Hunk ? (
                  <span dangerouslySetInnerHTML={{ __html: html }} />
                ) : (
                  <>
                    <span className="ln">{oldNo || ""}</span>
                    <span className="ln">{newNo || ""}</span>
                    <span className="mk">{kind === RowKind.Add ? "+" : kind === RowKind.Del ? "−" : ""}</span>
                    <code dangerouslySetInnerHTML={{ __html: html }} />
                  </>
                )}
              </div>
            ))}
          </div>
        );
      case "table":
        return <Table columns={block.columns} rows={block.rows} />;
      case "checklist":
        return (
          <ul className="checklist">
            {block.items.map((item) => (
              <li key={item.id}>
                <button role="checkbox" aria-checked={item.done} className="check" onClick={() => onCheck(item.id, !item.done)} />
                <span className={item.done ? "md-task-done" : undefined}>{item.text}</span>
              </li>
            ))}
          </ul>
        );
      case "stats":
        return (
          <div className="stats">
            {block.items.map((s, i) => (
              <div key={i} className="stat">
                <div className="stat-label">{s.label}</div>
                <div className="stat-value">{typeof s.value === "number" ? s.value.toLocaleString() : s.value}</div>
                {s.note && <div className="stat-note">{s.note}</div>}
              </div>
            ))}
          </div>
        );
      case "chart":
        if (asTable) {
          const t = chartTable(block);
          return <Table columns={t.columns} rows={t.rows} />;
        }
        return <Chart block={block} />;
    }
  },
  (a, b) => a.block.updated_at === b.block.updated_at && a.asTable === b.asTable,
);

function Table({ columns, rows }: { columns: string[]; rows: Cell[][] }) {
  const [sort, setSort] = useState<{ col: number; desc: boolean }>();
  const [all, setAll] = useState(false);
  const numeric = columns.map((_, c) => rows.length > 0 && rows.every((r) => r[c] === null || typeof r[c] === "number"));
  const sorted = sort
    ? [...rows].sort((a, b) => {
        const x = a[sort.col] ?? null;
        const y = b[sort.col] ?? null;
        const order = x === y ? 0 : x === null ? 1 : y === null ? -1 : x < y ? -1 : 1;
        return sort.desc ? -order : order;
      })
    : rows;
  const shown = all ? sorted : sorted.slice(0, TABLE_PAGE);
  return (
    <div className="table-wrap">
      <table className="data-table selectable">
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th
                key={i}
                className={numeric[i] ? "num" : undefined}
                onClick={() => setSort(sort?.col === i ? (sort.desc ? undefined : { col: i, desc: true }) : { col: i, desc: false })}
              >
                {c}
                {sort?.col === i && <span className="sort">{sort.desc ? "▾" : "▴"}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((r, ri) => (
            <tr key={ri}>
              {columns.map((_, ci) => (
                <td key={ci} className={numeric[ci] ? "num" : undefined}>
                  {r[ci] === null || r[ci] === undefined ? "" : typeof r[ci] === "number" ? r[ci].toLocaleString() : String(r[ci])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!all && rows.length > TABLE_PAGE && (
        <button className="tool-button table-more" onClick={() => setAll(true)}>
          Show all {rows.length.toLocaleString()} rows
        </button>
      )}
    </div>
  );
}

/** Plain text for the clipboard. */
export function blockText(block: RenderedBlock): string {
  switch (block.type) {
    case "markdown":
    case "callout":
      return block.text;
    case "code":
      return block.code;
    case "diff":
      return block.patch;
    case "table":
      return [block.columns, ...block.rows].map((r) => r.map((c) => c ?? "").join("\t")).join("\n");
    case "checklist":
      return block.items.map((i) => `- [${i.done ? "x" : " "}] ${i.text}`).join("\n");
    case "stats":
      return block.items.map((s) => `${s.label}: ${s.value}`).join("\n");
    case "chart": {
      const t = chartTable(block);
      return [t.columns, ...t.rows].map((r) => r.map((c) => c ?? "").join("\t")).join("\n");
    }
  }
}
