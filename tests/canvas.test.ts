import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../server/app.ts";
import { RowKind } from "../server/diff/rows.ts";

let app: App;

beforeAll(() => {
  app = startApp({ port: 0, dataDir: mkdtempSync(join(tmpdir(), "hq-canvas-")), release: "test" });
});
afterAll(() => app.stop());

async function op(name: string, input: unknown = {}) {
  const res = await fetch(`${app.url}/api/ops/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const get = async (canvas: string) => (await op("canvas.get", { canvas })).body.result;

test("blocks can be pushed, placed, patched and validated, and only changed blocks look new", async () => {
  const patch = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n keep\n-old <b>\n+new\n";
  await op("canvas.put", {
    canvas: "plan",
    title: "Plan",
    blocks: [
      { id: "intro", type: "markdown", text: "# Plan" },
      { id: "change", type: "diff", patch },
    ],
  });
  const first = await get("plan");
  expect(first.blocks[1].diff_rows.map((r: any) => r[0])).toEqual([RowKind.File, RowKind.Hunk, RowKind.Context, RowKind.Del, RowKind.Add]);
  expect(first.blocks[1].diff_rows[3][3]).toContain("&lt;b&gt;");

  await op("canvas.set_block", { canvas: "plan", block: { id: "top", type: "callout", tone: "warning", text: "Heads up" }, after: "" });
  await op("canvas.set_block", { canvas: "plan", block: { id: "rows", type: "table", columns: ["a"], rows: [[1]] }, after: "intro" });
  await op("canvas.patch_block", { canvas: "plan", id: "rows", set: { rows: [[1], [2]] } });
  const invalid = await op("canvas.patch_block", { canvas: "plan", id: "rows", set: { rows: "nope" } });
  expect(invalid.status).toBe(400);

  const after = await get("plan");
  expect(after.blocks.map((b: any) => b.id)).toEqual(["top", "intro", "rows", "change"]);
  expect(after.blocks[2].rows).toEqual([[1], [2]]);

  await op("canvas.put", { canvas: "plan", title: "Plan", blocks: [first.blocks[0], { id: "change", type: "diff", patch: "" }] });
  const replaced = await get("plan");
  expect(replaced.blocks[0].updated_at).toBe(first.blocks[0].updated_at);
  expect(replaced.blocks[1].updated_at).not.toBe(first.blocks[1].updated_at);
});

test("Hank's question wakes a watcher and stays open until Claude answers", async () => {
  await op("canvas.set_block", { canvas: "review", title: "Review", block: { id: "q", type: "markdown", text: "Why?" } });
  const ws = new WebSocket(`${app.url.replace("http", "ws")}/api/events`);
  await new Promise((r) => (ws.onopen = r));
  const question = new Promise<any>((r) => (ws.onmessage = (e) => JSON.parse(String(e.data)).topic === "questions" && r(JSON.parse(String(e.data)))));

  await op("canvas.comment", { canvas: "review", block: "q", text: "what does this do?", author: "hank" });
  expect((await question).data).toMatchObject({ canvas: "review", block: "q", text: "what does this do?" });
  ws.close();

  const open = (await op("canvas.questions")).body.result;
  expect(open.map((q: any) => [q.canvas, q.about.text])).toEqual([["review", "Why?"]]);

  await op("canvas.comment", { canvas: "review", block: "q", text: "It explains." });
  expect((await op("canvas.questions")).body.result).toEqual([]);
});
