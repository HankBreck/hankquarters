import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { type Attachment, classifyAttachment, isMarkdownPath } from "../todo-attachments.ts";
import { parseDue, parseRemind, PRIORITIES, type Priority } from "../todo-plan.ts";
import { defineOp, OpError, type OpContext } from "./registry.ts";

const List = z.enum(["today", "backlog"]);
const PriorityInput = z.enum(PRIORITIES);
const Due = z
  .string()
  .nullable()
  .describe('Due date: "today", "tomorrow", "+3", "fri", "dec 24", "2027-01-15"; null or "" clears it.');
const Remind = z
  .string()
  .nullable()
  .describe('Reminder time: "10m", "in 2 hours", "3pm", "tomorrow 9am", or an ISO timestamp; null or "" clears it.');

const AttachmentInput = z
  .union([
    z.string(),
    z
      .object({
        session: z.string().optional(),
        file: z.string().optional(),
        url: z.string().optional(),
        label: z.string().trim().max(200).optional(),
      })
      .refine((a) => [a.session, a.file, a.url].filter(Boolean).length === 1, "give exactly one of session, file or url"),
  ])
  .describe(
    'A Claude Code session id ("local_…"; a session finds its own in $CLAUDE_CODE_HOST_SESSION_ID), an absolute file path, or a claude: or https: URL (a claude.ai artifact, a GitHub PR, any page). As a string, or as {session|file|url, label}.',
  );
const Attachments = z.array(AttachmentInput).max(50);

function resolveAttachment(input: z.infer<typeof AttachmentInput>): Pick<Attachment, "kind" | "target" | "label"> {
  const raw = typeof input === "string" ? input : (input.session ?? input.file ?? input.url)!;
  const parsed = classifyAttachment(raw);
  if ("error" in parsed) throw new OpError("invalid_input", parsed.error);
  if (typeof input !== "string") {
    const expected = input.session ? "session" : input.file ? "file" : "url";
    if (parsed.kind !== expected) throw new OpError("invalid_input", `"${raw}" is not a ${expected}`);
  }
  const target = parsed.kind === "file" && parsed.target.startsWith("~/") ? homedir() + parsed.target.slice(1) : parsed.target;
  return { kind: parsed.kind, target, label: typeof input === "string" ? null : (input.label ?? null) };
}

function attachmentsOf(db: Database, todoId: number): Attachment[] {
  return db
    .query<Attachment, [number]>("SELECT * FROM todo_attachments WHERE todo_id = ? ORDER BY position, id")
    .all(todoId);
}

function insertAttachments(db: Database, todoId: number, inputs: z.infer<typeof Attachments>) {
  const resolved = inputs.map(resolveAttachment);
  const start =
    db.query<{ p: number | null }, [number]>("SELECT max(position) AS p FROM todo_attachments WHERE todo_id = ?").get(todoId)
      ?.p ?? 0;
  const now = new Date().toISOString();
  resolved.forEach((a, i) =>
    db.run("INSERT INTO todo_attachments (todo_id, kind, target, label, position, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
      todoId,
      a.kind,
      a.target,
      a.label,
      start + i + 1,
      now,
    ]),
  );
}

function dueDate(text: string | null): string | null {
  const parsed = parseDue(text ?? "");
  if (parsed === undefined) throw new OpError("invalid_input", `can't read due date "${text}"`);
  return parsed;
}

function remindAt(text: string | null): string | null {
  const parsed = parseRemind(text ?? "");
  if (parsed === undefined) throw new OpError("invalid_input", `can't read reminder time "${text}"`);
  return parsed;
}

export type Todo = {
  id: number;
  text: string;
  list: "today" | "backlog";
  position: number;
  priority: Priority;
  /** Local calendar date, YYYY-MM-DD. */
  due_date: string | null;
  remind_at: string | null;
  reminded_at: string | null;
  /** Markdown body of the todo's page. */
  note: string;
  /** Only in todos.list. */
  attachment_count?: number;
  done_at: string | null;
  created_at: string;
  updated_at: string;
};

function getTodo(db: Database, id: number): Todo {
  const row = db.query<Todo, [number]>("SELECT * FROM todos WHERE id = ?").get(id);
  if (!row) throw new OpError("not_found", `todo ${id} not found`);
  return row;
}

/** Dated todos from both lists share sections, so positions are ordered across all todos. */
function nextPosition(db: Database): number {
  const row = db.query<{ p: number | null }, []>("SELECT max(position) AS p FROM todos").get();
  return (row?.p ?? 0) + 1;
}

export const todosList = defineOp({
  name: "todos.list",
  description:
    "List todos. Open items always show; done items show only on the day they were completed, so unfinished work carries over to the next day. `today` holds what is on for today: undated todos on the Today list and anything due today or overdue; `backlog` holds the rest (upcoming and undated backlog todos).",
  input: z.object({}),
  handler: ({ db }) => {
    const rows = db
      .query<Todo, []>(
        `SELECT t.*, (SELECT count(*) FROM todo_attachments a WHERE a.todo_id = t.id) AS attachment_count FROM todos t
         WHERE done_at IS NULL OR date(done_at, 'localtime') = date('now', 'localtime')
         ORDER BY position`,
      )
      .all();
    const today = db.query<{ d: string }, []>("SELECT date('now', 'localtime') AS d").get()!.d;
    const isToday = (t: Todo) => (t.due_date ? t.due_date <= today : t.list === "today");
    return { today: rows.filter(isToday), backlog: rows.filter((t) => !isToday(t)) };
  },
});

export const todosAdd = defineOp({
  name: "todos.add",
  description:
    "Add a todo to today's list (default) or the backlog, optionally with a priority, due date, reminder, a markdown note for its page, and attachments. To file a review item for Hank from a Claude Code session, put what to review and why in `note` and attach your own session (its id is in $CLAUDE_CODE_HOST_SESSION_ID) plus the plan file, PR or artifact.",
  input: z.object({
    text: z.string().trim().min(1),
    list: List.default("today"),
    priority: PriorityInput.default("none"),
    due: Due.optional(),
    remind: Remind.optional(),
    note: z.string().max(100_000).default(""),
    attachments: Attachments.default([]),
  }),
  handler: ({ db, emit }, { text, list, priority, due, remind, note, attachments }) => {
    const now = new Date().toISOString();
    const id = db.transaction(() => {
      const { lastInsertRowid } = db.run(
        `INSERT INTO todos (text, list, position, priority, due_date, remind_at, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [text, list, nextPosition(db), priority, dueDate(due ?? null), remindAt(remind ?? null), note, now, now],
      );
      insertAttachments(db, Number(lastInsertRowid), attachments);
      return Number(lastInsertRowid);
    })();
    emit("todos", { action: "add", id });
    return { ...getTodo(db, id), attachments: attachmentsOf(db, id) };
  },
});

export const todosUpdate = defineOp({
  name: "todos.update",
  description:
    "Edit a todo: change its text, note, priority, due date or reminder, mark it done or not done, move it between lists, or reorder it (position is a sort key; todos sort ascending).",
  input: z.object({
    id: z.number().int(),
    text: z.string().trim().min(1).optional(),
    done: z.boolean().optional(),
    list: List.optional(),
    position: z.number().optional(),
    priority: PriorityInput.optional(),
    due: Due.optional(),
    remind: Remind.optional(),
    note: z.string().max(100_000).optional(),
  }),
  handler: ({ db, emit }, { id, text, done, list, position, priority, due, remind, note }) => {
    const todo = getTodo(db, id);
    const now = new Date().toISOString();
    const remind_at = remind === undefined ? todo.remind_at : remindAt(remind);
    const next = {
      text: text ?? todo.text,
      list: list ?? todo.list,
      position: position ?? (list && list !== todo.list ? nextPosition(db) : todo.position),
      priority: priority ?? todo.priority,
      note: note ?? todo.note,
      due_date: due === undefined ? todo.due_date : dueDate(due),
      remind_at,
      // Setting a reminder, even to the same time, arms it again.
      reminded_at: remind === undefined ? todo.reminded_at : null,
      done_at: done === undefined ? todo.done_at : done ? (todo.done_at ?? now) : null,
    };
    db.run(
      `UPDATE todos SET text = ?, list = ?, position = ?, priority = ?, note = ?, due_date = ?, remind_at = ?,
       reminded_at = ?, done_at = ?, updated_at = ? WHERE id = ?`,
      [next.text, next.list, next.position, next.priority, next.note, next.due_date, next.remind_at, next.reminded_at, next.done_at, now, id],
    );
    emit("todos", { action: "update", id });
    return getTodo(db, id);
  },
});

export const todosDelete = defineOp({
  name: "todos.delete",
  description: "Delete a todo.",
  input: z.object({ id: z.number().int() }),
  handler: ({ db, emit }, { id }) => {
    getTodo(db, id);
    db.run("DELETE FROM todos WHERE id = ?", [id]);
    emit("todos", { action: "delete", id });
    return { deleted: id };
  },
});

export const todosGet = defineOp({
  name: "todos.get",
  description: "A todo with its note and attachments.",
  input: z.object({ id: z.number().int() }),
  handler: ({ db }, { id }) => ({ ...getTodo(db, id), attachments: attachmentsOf(db, id) }),
});

export const todosAttach = defineOp({
  name: "todos.attach",
  description: "Attach Claude Code sessions, files or links to a todo. Returns the todo's attachments.",
  input: z.object({ id: z.number().int(), attachments: Attachments.min(1) }),
  handler: ({ db, emit }, { id, attachments }) => {
    getTodo(db, id);
    db.transaction(() => insertAttachments(db, id, attachments))();
    emit("todos", { action: "attach", id });
    return attachmentsOf(db, id);
  },
});

export const todosDetach = defineOp({
  name: "todos.detach",
  description: "Remove an attachment from its todo, by the attachment's id.",
  input: z.object({ attachment_id: z.number().int() }),
  handler: ({ db, emit }, { attachment_id }) => {
    const row = db.query<Attachment, [number]>("SELECT * FROM todo_attachments WHERE id = ?").get(attachment_id);
    if (!row) throw new OpError("not_found", `attachment ${attachment_id} not found`);
    db.run("DELETE FROM todo_attachments WHERE id = ?", [attachment_id]);
    emit("todos", { action: "detach", id: row.todo_id });
    return { deleted: attachment_id };
  },
});

const MAX_FILE_BYTES = 2_000_000;

/** Reads only files attached to a todo, and only markdown, so the UI can render a plan in place. */
export const todosReadAttachment = defineOp({
  name: "todos.read_attachment",
  description: "The text of a markdown file attached to a todo, for showing it rendered.",
  mcp: false,
  input: z.object({ attachment_id: z.number().int() }),
  handler: ({ db }, { attachment_id }) => {
    const row = db.query<Attachment, [number]>("SELECT * FROM todo_attachments WHERE id = ?").get(attachment_id);
    if (!row || row.kind !== "file") throw new OpError("not_found", `file attachment ${attachment_id} not found`);
    if (!isMarkdownPath(row.target)) throw new OpError("invalid_input", "only markdown files are shown in hq");
    let size: number;
    try {
      size = statSync(row.target).size;
    } catch {
      throw new OpError("not_found", `${row.target} no longer exists`);
    }
    if (size > MAX_FILE_BYTES) throw new OpError("invalid_input", `${row.target} is too large to show`);
    return { path: row.target, text: readFileSync(row.target, "utf8") };
  },
});

/**
 * Sends a desktop notification for every open todo whose reminder has come, once each. The daemon
 * runs this on a timer, so reminders fire with no window open and catch up after a restart.
 */
export function fireReminders({ db, emit }: Pick<OpContext, "db" | "emit">, now = new Date()): number[] {
  const due = db
    .query<Todo, [string]>(
      `SELECT * FROM todos WHERE remind_at IS NOT NULL AND reminded_at IS NULL AND done_at IS NULL AND remind_at <= ?
       ORDER BY remind_at`,
    )
    .all(now.toISOString());
  for (const t of due) {
    db.run("UPDATE todos SET reminded_at = ? WHERE id = ?", [now.toISOString(), t.id]);
    emit("notify", { title: "Reminder", body: t.text, route: "today" });
  }
  if (due.length) emit("todos", { action: "remind", ids: due.map((t) => t.id) });
  return due.map((t) => t.id);
}

export const todoOps = [todosList, todosGet, todosAdd, todosUpdate, todosDelete, todosAttach, todosDetach, todosReadAttachment];
