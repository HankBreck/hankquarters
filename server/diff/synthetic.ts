import { escapeHtml, highlightLine } from "./highlight.ts";
import { type Row, RowKind } from "./rows.ts";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SNIPPETS = [
  "const result = await client.query(`SELECT * FROM members WHERE id = ${id}`);",
  "if (!response.ok) throw new Error(\"request failed: \" + response.status);",
  "export function computeScore(rows: Row[], weights: Record<string, number>): number {",
  "  return rows.reduce((acc, row) => acc + (weights[row.kpi] ?? 0) * row.value, 0);",
  "// Recompute the rollup when the entity hierarchy changes.",
  "for (const entity of hierarchy.children) {",
  "  const total = entity.metrics.filter((m) => m.enabled).length * 1.5;",
  "}",
  "import { defineOp, OpError } from './registry.ts';",
  "  private readonly cache = new Map<string, Promise<Result>>();",
  "  switch (kind) { case 'add': return 3; case 'del': return 4; default: return 2; }",
  "type Threshold = { min: number; max: number; label: string };",
];

/** Builds a deterministic PR-shaped diff of roughly `lines` rows, with a review thread every few hundred. */
export function syntheticDiff(lines: number, seed = 1): Row[] {
  const rand = rng(seed);
  const pick = () => SNIPPETS[Math.floor(rand() * SNIPPETS.length)]!;
  const rows: Row[] = [];
  let file = 0;
  while (rows.length < lines) {
    file++;
    rows.push([RowKind.File, 0, 0, escapeHtml(`src/module_${file}/service_${file}.ts`)]);
    let oldNo = 1;
    let newNo = 1;
    const hunks = 1 + Math.floor(rand() * 12);
    for (let h = 0; h < hunks && rows.length < lines; h++) {
      oldNo += Math.floor(rand() * 80);
      newNo = oldNo + Math.floor(rand() * 10);
      rows.push([RowKind.Hunk, 0, 0, escapeHtml(`@@ -${oldNo},40 +${newNo},44 @@ class Service${file}`)]);
      const body = 20 + Math.floor(rand() * 200);
      for (let i = 0; i < body; i++) {
        const r = rand();
        const indent = "  ".repeat(Math.floor(rand() * 4));
        const html = highlightLine(indent + pick());
        if (r < 0.6) rows.push([RowKind.Context, oldNo++, newNo++, html]);
        else if (r < 0.8) rows.push([RowKind.Add, 0, newNo++, html]);
        else rows.push([RowKind.Del, oldNo++, 0, html]);
        if (rows.length % 400 === 0) {
          rows.push([
            RowKind.Thread,
            0,
            0,
            "<b>Claude</b> Why does this recompute the rollup on every change? It looks like the cache above already covers it. Worth checking before approving.",
          ]);
        }
      }
    }
  }
  return rows;
}
