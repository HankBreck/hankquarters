import type { Database } from "bun:sqlite";
import { z } from "zod";
import { type Block, BlockSchema, type RenderedBlock, render } from "../canvas/blocks.ts";
import { defineOp, OpError, type OpContext } from "./registry.ts";

const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/, "lowercase letters, digits and dashes");
const Notify = z
  .string()
  .max(200)
  .optional()
  .describe("If set, Hank gets a desktop notification with this text that opens the canvas.");

export type CanvasSummary = { slug: string; title: string; updated_at: string; blocks: number; open_questions: number };

export type Comment = { id: number; canvas: string; block: string | null; author: "hank" | "claude"; text: string; created_at: string };

export type Canvas = { slug: string; title: string; created_at: string; updated_at: string; blocks: RenderedBlock[]; comments: Comment[] };

type CanvasRow = Omit<Canvas, "blocks" | "comments"> & { deleted_at: string | null };
type BlockRow = { id: string; position: number; data: string; updated_at: string };

const MAX_BLOCK_BYTES = 2_000_000;

function getRow(db: Database, slug: string): CanvasRow {
  const row = db.query<CanvasRow, [string]>("SELECT * FROM canvases WHERE slug = ? AND deleted_at IS NULL").get(slug);
  if (!row) throw new OpError("not_found", `canvas ${slug} not found`);
  return row;
}

function blockRows(db: Database, slug: string): BlockRow[] {
  return db.query<BlockRow, [string]>("SELECT id, position, data, updated_at FROM canvas_blocks WHERE canvas = ? ORDER BY position").all(slug);
}

function serialize(block: Block): string {
  const json = JSON.stringify(block);
  if (json.length > MAX_BLOCK_BYTES) throw new OpError("invalid_input", `block ${block.id} is over ${MAX_BLOCK_BYTES} bytes`);
  return json;
}

/** Creates the canvas if needed and marks it changed; returns the timestamp used. */
function touch(db: Database, slug: string, title?: string): string {
  // Strictly later than the last change, so a changed block always gets a new timestamp to flash on.
  const last = db.query<{ updated_at: string }, [string]>("SELECT updated_at FROM canvases WHERE slug = ?").get(slug);
  const prev = last ? Date.parse(last.updated_at) : 0;
  const now = new Date(Math.max(Date.now(), prev + 1)).toISOString();
  db.run(
    `INSERT INTO canvases (slug, title, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (slug) DO UPDATE SET title = coalesce(?, title), updated_at = excluded.updated_at, deleted_at = NULL`,
    [slug, title ?? slug, now, now, title ?? null],
  );
  return now;
}

function announce(ctx: OpContext, slug: string, action: string, block: string | undefined, notify: string | undefined) {
  ctx.emit("canvas", { canvas: slug, action, block });
  if (notify) {
    const { title } = getRow(ctx.db, slug);
    ctx.emit("notify", { title, body: notify, route: `canvas?c=${slug}` });
  }
}

function readCanvas(db: Database, slug: string): Canvas {
  const { deleted_at: _, ...row } = getRow(db, slug);
  const blocks = blockRows(db, slug).map((b) => render(JSON.parse(b.data) as Block, b.updated_at));
  const comments = db.query<Comment, [string]>("SELECT * FROM canvas_comments WHERE canvas = ? ORDER BY id").all(slug);
  return { ...row, blocks, comments };
}

export const canvasList = defineOp({
  name: "canvas.list",
  description: "List canvases, most recently changed first, with how many questions from Hank are waiting for an answer.",
  input: z.object({}),
  handler: ({ db }): CanvasSummary[] =>
    db
      .query<CanvasSummary, []>(
        `SELECT c.slug, c.title, c.updated_at,
                (SELECT count(*) FROM canvas_blocks b WHERE b.canvas = c.slug) AS blocks,
                (SELECT count(*) FROM canvas_comments q
                 WHERE q.canvas = c.slug AND q.author = 'hank'
                   AND q.id = (SELECT max(id) FROM canvas_comments r WHERE r.canvas = q.canvas AND r.block IS q.block)) AS open_questions
         FROM canvases c WHERE c.deleted_at IS NULL ORDER BY c.updated_at DESC`,
      )
      .all(),
});

export const canvasGet = defineOp({
  name: "canvas.get",
  description: "Read a canvas: its blocks in order and every comment thread.",
  input: z.object({ canvas: Slug }),
  handler: ({ db }, { canvas }) => readCanvas(db, canvas),
});

export const canvasPut = defineOp({
  name: "canvas.put",
  description:
    "Create a canvas, or replace all of its blocks, in one call. Canvases are documents Claude pushes for Hank to read: blocks of markdown, callout, code, diff, table, checklist, stats or chart. Give every block a stable id so later calls can change one block with canvas.set_block or canvas.patch_block, which Hank sees update in place.",
  input: z.object({ canvas: Slug, title: z.string().min(1).max(200), blocks: z.array(BlockSchema).max(500), notify: Notify }),
  handler: (ctx, { canvas, title, blocks, notify }) => {
    const ids = new Set<string>();
    for (const b of blocks) {
      if (ids.has(b.id)) throw new OpError("invalid_input", `duplicate block id ${b.id}`);
      ids.add(b.id);
    }
    const serialized = blocks.map(serialize);
    ctx.db.transaction(() => {
      const now = touch(ctx.db, canvas, title);
      const old = new Map(blockRows(ctx.db, canvas).map((b) => [b.id, b]));
      ctx.db.run("DELETE FROM canvas_blocks WHERE canvas = ?", [canvas]);
      blocks.forEach((b, i) => {
        // Blocks that did not change keep their timestamp, so the UI only flashes the ones that did.
        const same = old.get(b.id)?.data === serialized[i];
        ctx.db.run("INSERT INTO canvas_blocks (canvas, id, position, type, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [
          canvas,
          b.id,
          i + 1,
          b.type,
          serialized[i]!,
          same ? old.get(b.id)!.updated_at : now,
        ]);
      });
    })();
    announce(ctx, canvas, "put", undefined, notify);
    return { canvas, blocks: blocks.length };
  },
});

export const canvasSetBlock = defineOp({
  name: "canvas.set_block",
  description:
    "Add a block to a canvas or replace the block with the same id. New blocks go at the end unless `after` (a block id, or \"\" for the top) says where; an existing block stays where it is unless `after` is given. Creates the canvas if it does not exist.",
  input: z.object({
    canvas: Slug,
    block: BlockSchema,
    after: z.string().optional(),
    title: z.string().min(1).max(200).optional().describe("Canvas title, used when this call creates the canvas."),
    notify: Notify,
  }),
  handler: (ctx, { canvas, block, after, title, notify }) => {
    const data = serialize(block);
    ctx.db.transaction(() => {
      const now = touch(ctx.db, canvas, title);
      const rows = blockRows(ctx.db, canvas);
      const existing = rows.find((r) => r.id === block.id);
      let position = existing?.position ?? (rows.at(-1)?.position ?? 0) + 1;
      if (after !== undefined) {
        const others = rows.filter((r) => r.id !== block.id);
        const index = after === "" ? -1 : others.findIndex((r) => r.id === after);
        if (after !== "" && index < 0) throw new OpError("not_found", `block ${after} not found in ${canvas}`);
        const before = others[index]?.position ?? (others[0]?.position ?? 1) - 1;
        const next = others[index + 1]?.position ?? before + 2;
        position = (before + next) / 2;
      }
      ctx.db.run(
        `INSERT INTO canvas_blocks (canvas, id, position, type, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (canvas, id) DO UPDATE SET position = excluded.position, type = excluded.type, data = excluded.data, updated_at = excluded.updated_at`,
        [canvas, block.id, position, block.type, data, now],
      );
    })();
    announce(ctx, canvas, "set_block", block.id, notify);
    return { canvas, block: block.id };
  },
});

export const canvasPatchBlock = defineOp({
  name: "canvas.patch_block",
  description:
    "Change some fields of one block, keeping the rest: e.g. `{ rows: [...] }` on a table or `{ text }` on markdown. The result must still be a valid block of the same type.",
  input: z.object({ canvas: Slug, id: z.string(), set: z.record(z.string(), z.unknown()), notify: Notify }),
  handler: (ctx, { canvas, id, set, notify }) => {
    ctx.db.transaction(() => {
      const row = blockRows(ctx.db, canvas).find((r) => r.id === id);
      if (!row) throw new OpError("not_found", `block ${id} not found in ${canvas}`);
      const current = JSON.parse(row.data) as Block;
      const parsed = BlockSchema.safeParse({ ...current, ...set, id, type: current.type });
      if (!parsed.success) throw new OpError("invalid_input", z.prettifyError(parsed.error));
      const now = touch(ctx.db, canvas);
      ctx.db.run("UPDATE canvas_blocks SET data = ?, updated_at = ? WHERE canvas = ? AND id = ?", [serialize(parsed.data), now, canvas, id]);
    })();
    announce(ctx, canvas, "patch_block", id, notify);
    return { canvas, block: id };
  },
});

export const canvasRemoveBlock = defineOp({
  name: "canvas.remove_block",
  description: "Remove one block from a canvas. Its comment thread is kept.",
  input: z.object({ canvas: Slug, id: z.string() }),
  handler: (ctx, { canvas, id }) => {
    getRow(ctx.db, canvas);
    const { changes } = ctx.db.run("DELETE FROM canvas_blocks WHERE canvas = ? AND id = ?", [canvas, id]);
    if (!changes) throw new OpError("not_found", `block ${id} not found in ${canvas}`);
    touch(ctx.db, canvas);
    announce(ctx, canvas, "remove_block", id, undefined);
    return { canvas, removed: id };
  },
});

export const canvasCheck = defineOp({
  name: "canvas.check",
  description: "Tick or untick one item of a checklist block.",
  input: z.object({ canvas: Slug, block: z.string(), item: z.string(), done: z.boolean() }),
  handler: (ctx, { canvas, block, item, done }) => {
    ctx.db.transaction(() => {
      const row = blockRows(ctx.db, canvas).find((r) => r.id === block);
      const current = row && (JSON.parse(row.data) as Block);
      if (current?.type !== "checklist") throw new OpError("not_found", `checklist ${block} not found in ${canvas}`);
      if (!current.items.some((i) => i.id === item)) throw new OpError("not_found", `item ${item} not found in ${block}`);
      const next = { ...current, items: current.items.map((i) => (i.id === item ? { ...i, done } : i)) };
      const now = touch(ctx.db, canvas);
      ctx.db.run("UPDATE canvas_blocks SET data = ?, updated_at = ? WHERE canvas = ? AND id = ?", [JSON.stringify(next), now, canvas, block]);
    })();
    announce(ctx, canvas, "check", block, undefined);
    return { canvas, block, item, done };
  },
});

export const canvasComment = defineOp({
  name: "canvas.comment",
  description:
    "Add to a comment thread on a block (or on the canvas as a whole when `block` is omitted). Hank's comments are questions for Claude: each one is also broadcast on the `questions` topic, so `hq events --topic questions` under Monitor wakes a session to answer it here.",
  input: z.object({
    canvas: Slug,
    block: z.string().optional(),
    text: z.string().trim().min(1).max(20_000),
    author: z.enum(["hank", "claude"]).default("claude"),
  }),
  handler: (ctx, { canvas, block, text, author }) => {
    const { title } = getRow(ctx.db, canvas);
    const now = new Date().toISOString();
    const { lastInsertRowid } = ctx.db.run(
      "INSERT INTO canvas_comments (canvas, block, author, text, created_at) VALUES (?, ?, ?, ?, ?)",
      [canvas, block ?? null, author, text, now],
    );
    ctx.emit("canvas", { canvas, action: "comment", block, author });
    if (author === "hank") ctx.emit("questions", { canvas, title, block: block ?? null, text, id: Number(lastInsertRowid) });
    if (author === "claude") ctx.emit("notify", { title, body: `Claude answered: ${text.slice(0, 140)}`, route: `canvas?c=${canvas}` });
    return { id: Number(lastInsertRowid) };
  },
});

export const canvasQuestions = defineOp({
  name: "canvas.questions",
  description: "Threads where Hank asked something and Claude has not replied yet, across every canvas, oldest first, with the block they are about.",
  input: z.object({}),
  handler: ({ db }) => {
    const waiting = db
      .query<Comment, []>(
        `SELECT q.* FROM canvas_comments q JOIN canvases c ON c.slug = q.canvas AND c.deleted_at IS NULL
         WHERE q.author = 'hank' AND q.id = (SELECT max(id) FROM canvas_comments r WHERE r.canvas = q.canvas AND r.block IS q.block)
         ORDER BY q.id`,
      )
      .all();
    return waiting.map((q) => {
      const row = q.block ? blockRows(db, q.canvas).find((b) => b.id === q.block) : undefined;
      return { ...q, about: row ? JSON.parse(row.data) : null };
    });
  },
});

export const canvasDelete = defineOp({
  name: "canvas.delete",
  description: "Delete a canvas. It is kept, hidden, so canvas.restore can bring it back.",
  input: z.object({ canvas: Slug }),
  handler: (ctx, { canvas }) => {
    getRow(ctx.db, canvas);
    ctx.db.run("UPDATE canvases SET deleted_at = ? WHERE slug = ?", [new Date().toISOString(), canvas]);
    ctx.emit("canvas", { canvas, action: "delete" });
    return { deleted: canvas };
  },
});

export const canvasRestore = defineOp({
  name: "canvas.restore",
  description: "Bring back a deleted canvas.",
  input: z.object({ canvas: Slug }),
  handler: (ctx, { canvas }) => {
    const { changes } = ctx.db.run("UPDATE canvases SET deleted_at = NULL WHERE slug = ?", [canvas]);
    if (!changes) throw new OpError("not_found", `canvas ${canvas} not found`);
    ctx.emit("canvas", { canvas, action: "restore" });
    return { restored: canvas };
  },
});

export const canvasOps = [
  canvasList,
  canvasGet,
  canvasPut,
  canvasSetBlock,
  canvasPatchBlock,
  canvasRemoveBlock,
  canvasCheck,
  canvasComment,
  canvasQuestions,
  canvasDelete,
  canvasRestore,
];
