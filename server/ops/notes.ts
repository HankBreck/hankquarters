import type { Database } from "bun:sqlite";
import { z } from "zod";
import { MATCH_END, MATCH_START, titleOf } from "../notes-text.ts";
import { defineOp, OpError } from "./registry.ts";

export type Note = {
  id: number;
  title: string;
  body: string;
  pinned: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

/** A row in the note list. In search results `preview` marks matches with \u0001 … \u0002. */
export type NoteSummary = Pick<Note, "id" | "title" | "pinned" | "updated_at"> & { preview: string };

function previewOf(body: string): string {
  const lines = body.split("\n").filter((l) => l.trim() && !/^\s*(```|~~~)/.test(l));
  return lines
    .slice(1)
    .map((l) => l.replace(/^\s*(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|>\s*|\d+[.)]\s+)/, ""))
    .join(" ")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 160);
}

/** Turns free text into an FTS5 query: every word must match, each as a prefix, so no input is a syntax error. */
export function ftsQuery(text: string): string | null {
  const words = text.match(/[\p{L}\p{N}_]+/gu);
  return words ? words.map((w) => `"${w}"*`).join(" ") : null;
}

function getNote(db: Database, id: number): Note {
  const row = db.query<Note, [number]>("SELECT * FROM notes WHERE id = ?").get(id);
  if (!row) throw new OpError("not_found", `note ${id} not found`);
  return row;
}

/** updated_at is the conflict token, so two writes in the same millisecond must still get different stamps. */
function laterThan(previous: string): string {
  const now = Date.now();
  const prev = Date.parse(previous);
  return new Date(now > prev ? now : prev + 1).toISOString();
}

function writeBody(db: Database, note: Note, body: string): Note {
  db.run("UPDATE notes SET title = ?, body = ?, updated_at = ? WHERE id = ?", [titleOf(body), body, laterThan(note.updated_at), note.id]);
  return getNote(db, note.id);
}

export const notesList = defineOp({
  name: "notes.list",
  description:
    "List notes, pinned first then most recently edited. With `query`, full-text search instead (every word must match, as a prefix), best matches first.",
  input: z.object({ query: z.string().optional(), limit: z.number().int().min(1).max(1000).default(300) }),
  handler: ({ db }, { query, limit }): NoteSummary[] => {
    const match = query?.trim() ? ftsQuery(query) : null;
    if (query?.trim() && !match) return [];
    if (match) {
      return db
        .query<NoteSummary, [string, string, string, number]>(
          `SELECT n.id, n.title, n.pinned, n.updated_at,
                  snippet(notes_fts, 1, ?, ?, '…', 18) AS preview
           FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid
           WHERE notes_fts MATCH ? AND n.deleted_at IS NULL
           ORDER BY bm25(notes_fts, 5.0, 1.0)
           LIMIT ?`,
        )
        .all(MATCH_START, MATCH_END, match, limit);
    }
    return db
      .query<Note, [number]>("SELECT * FROM notes WHERE deleted_at IS NULL ORDER BY pinned DESC, updated_at DESC LIMIT ?")
      .all(limit)
      .map(({ id, title, pinned, updated_at, body }) => ({ id, title, pinned, updated_at, preview: previewOf(body) }));
  },
});

export const notesGet = defineOp({
  name: "notes.get",
  description: "Read a note's full markdown body.",
  input: z.object({ id: z.number().int() }),
  handler: ({ db }, { id }) => getNote(db, id),
});

export const notesCreate = defineOp({
  name: "notes.create",
  description: "Create a markdown note. Its title is its first line.",
  input: z.object({ body: z.string().default("") }),
  handler: ({ db, emit }, { body }) => {
    const now = new Date().toISOString();
    const { lastInsertRowid } = db.run(
      "INSERT INTO notes (title, body, created_at, updated_at) VALUES (?, ?, ?, ?)",
      [titleOf(body), body, now, now],
    );
    const note = getNote(db, Number(lastInsertRowid));
    emit("notes", { action: "create", id: note.id });
    return note;
  },
});

export const notesUpdate = defineOp({
  name: "notes.update",
  description:
    "Replace a note's body, or pin/unpin it. Pass `expected_updated_at` (from notes.get) to fail with a conflict instead of overwriting an edit made since you read it. To add to a note without replacing it, use notes.append.",
  input: z.object({
    id: z.number().int(),
    body: z.string().optional(),
    pinned: z.boolean().optional(),
    expected_updated_at: z.string().optional(),
  }),
  handler: ({ db, emit }, { id, body, pinned, expected_updated_at }) => {
    const note = getNote(db, id);
    if (expected_updated_at && expected_updated_at !== note.updated_at) {
      throw new OpError("conflict", `note ${id} changed at ${note.updated_at}, after ${expected_updated_at}`);
    }
    // Pinning leaves updated_at alone so it never conflicts with an edit in progress.
    if (pinned !== undefined) db.run("UPDATE notes SET pinned = ? WHERE id = ?", [pinned ? 1 : 0, id]);
    const result = body !== undefined && body !== note.body ? writeBody(db, note, body) : getNote(db, id);
    emit("notes", { action: "update", id });
    return result;
  },
});

export const notesAppend = defineOp({
  name: "notes.append",
  description: "Add markdown to the end of a note, after a blank line, without touching what is already there.",
  input: z.object({ id: z.number().int(), text: z.string().min(1) }),
  handler: ({ db, emit }, { id, text }) => {
    const note = getNote(db, id);
    const body = note.body.trim() ? `${note.body.replace(/\s+$/, "")}\n\n${text}` : text;
    const result = writeBody(db, note, body);
    emit("notes", { action: "update", id });
    return result;
  },
});

export const notesDelete = defineOp({
  name: "notes.delete",
  description: "Delete a note. It is kept, hidden, so notes.restore can bring it back.",
  input: z.object({ id: z.number().int() }),
  handler: ({ db, emit }, { id }) => {
    getNote(db, id);
    db.run("UPDATE notes SET deleted_at = ? WHERE id = ?", [new Date().toISOString(), id]);
    emit("notes", { action: "delete", id });
    return { deleted: id };
  },
});

export const notesRestore = defineOp({
  name: "notes.restore",
  description: "Bring back a deleted note.",
  input: z.object({ id: z.number().int() }),
  handler: ({ db, emit }, { id }) => {
    getNote(db, id);
    db.run("UPDATE notes SET deleted_at = NULL WHERE id = ?", [id]);
    emit("notes", { action: "restore", id });
    return getNote(db, id);
  },
});

export const noteOps = [notesList, notesGet, notesCreate, notesUpdate, notesAppend, notesDelete, notesRestore];
