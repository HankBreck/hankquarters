import { z } from "zod";
import { escapeHtml, highlightLine } from "../diff/highlight.ts";
import { RowKind, type Row } from "../diff/rows.ts";

const id = z.string().regex(/^[\w.-]{1,64}$/, "letters, digits, _ . - (max 64)");
const base = { id, title: z.string().max(200).optional() };
const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const BlockSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("markdown"), text: z.string() }),
  z.object({ ...base, type: z.literal("callout"), tone: z.enum(["info", "success", "warning", "danger"]).default("info"), text: z.string() }),
  z.object({ ...base, type: z.literal("code"), code: z.string(), language: z.string().optional() }),
  z.object({ ...base, type: z.literal("diff"), patch: z.string().describe("A unified diff, as `git diff` prints it.") }),
  z.object({
    ...base,
    type: z.literal("table"),
    columns: z.array(z.string()).min(1),
    rows: z.array(z.array(cell)).max(5000),
  }),
  z.object({
    ...base,
    type: z.literal("checklist"),
    items: z.array(z.object({ id, text: z.string(), done: z.boolean().default(false) })).max(500),
  }),
  z.object({
    ...base,
    type: z.literal("stats"),
    items: z.array(z.object({ label: z.string(), value: z.union([z.string(), z.number()]), note: z.string().optional() })).max(12),
  }),
  z.object({
    ...base,
    type: z.literal("chart"),
    kind: z.enum(["bar", "line"]),
    x: z.array(z.union([z.string(), z.number()])).min(1).max(500),
    series: z
      .array(z.object({ name: z.string(), values: z.array(z.number().nullable()) }))
      .min(1)
      .max(8)
      .describe("At most 8 series; fold the rest into an 'Other' series."),
    unit: z.string().optional(),
  }),
]);

export type Block = z.infer<typeof BlockSchema>;
export type BlockType = Block["type"];

/** What the UI receives: the block plus anything the daemon renders for it. */
export type RenderedBlock = Block & { updated_at: string; html?: string[]; diff_rows?: Row[] };

const MAX_LINES = 5000;

/** Code and diffs are highlighted here, once, so the UI only places ready-made lines. */
export function render(block: Block, updated_at: string): RenderedBlock {
  if (block.type === "code") return { ...block, updated_at, html: block.code.split("\n").slice(0, MAX_LINES).map(highlightLine) };
  if (block.type === "diff") return { ...block, updated_at, diff_rows: diffRows(block.patch) };
  return { ...block, updated_at };
}

export function diffRows(patch: string): Row[] {
  const rows: Row[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const line of patch.split("\n")) {
    if (rows.length >= MAX_LINES) break;
    const file = line.match(/^diff --git a\/(.*) b\/(.*)$/);
    if (file) {
      rows.push([RowKind.File, 0, 0, escapeHtml(file[2]!)]);
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      rows.push([RowKind.Hunk, 0, 0, escapeHtml(line)]);
      continue;
    }
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|\\ No newline)/.test(line)) continue;
    if (line.startsWith("+")) rows.push([RowKind.Add, 0, newNo++, highlightLine(line.slice(1))]);
    else if (line.startsWith("-")) rows.push([RowKind.Del, oldNo++, 0, highlightLine(line.slice(1))]);
    else if (line.startsWith(" ")) rows.push([RowKind.Context, oldNo++, newNo++, highlightLine(line.slice(1))]);
  }
  return rows;
}
