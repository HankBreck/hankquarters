import type { Database } from "bun:sqlite";
import { z } from "zod";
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
        `SELECT * FROM todos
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
  description: "Add a todo to today's list (default) or the backlog, optionally with a priority, due date and reminder.",
  input: z.object({
    text: z.string().trim().min(1),
    list: List.default("today"),
    priority: PriorityInput.default("none"),
    due: Due.optional(),
    remind: Remind.optional(),
  }),
  handler: ({ db, emit }, { text, list, priority, due, remind }) => {
    const now = new Date().toISOString();
    const { lastInsertRowid } = db.run(
      `INSERT INTO todos (text, list, position, priority, due_date, remind_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [text, list, nextPosition(db), priority, dueDate(due ?? null), remindAt(remind ?? null), now, now],
    );
    const todo = getTodo(db, Number(lastInsertRowid));
    emit("todos", { action: "add", id: todo.id });
    return todo;
  },
});

export const todosUpdate = defineOp({
  name: "todos.update",
  description:
    "Edit a todo: change its text, priority, due date or reminder, mark it done or not done, move it between lists, or reorder it (position is a sort key; todos sort ascending).",
  input: z.object({
    id: z.number().int(),
    text: z.string().trim().min(1).optional(),
    done: z.boolean().optional(),
    list: List.optional(),
    position: z.number().optional(),
    priority: PriorityInput.optional(),
    due: Due.optional(),
    remind: Remind.optional(),
  }),
  handler: ({ db, emit }, { id, text, done, list, position, priority, due, remind }) => {
    const todo = getTodo(db, id);
    const now = new Date().toISOString();
    const remind_at = remind === undefined ? todo.remind_at : remindAt(remind);
    const next = {
      text: text ?? todo.text,
      list: list ?? todo.list,
      position: position ?? (list && list !== todo.list ? nextPosition(db) : todo.position),
      priority: priority ?? todo.priority,
      due_date: due === undefined ? todo.due_date : dueDate(due),
      remind_at,
      // Setting a reminder, even to the same time, arms it again.
      reminded_at: remind === undefined ? todo.reminded_at : null,
      done_at: done === undefined ? todo.done_at : done ? (todo.done_at ?? now) : null,
    };
    db.run(
      `UPDATE todos SET text = ?, list = ?, position = ?, priority = ?, due_date = ?, remind_at = ?, reminded_at = ?,
       done_at = ?, updated_at = ? WHERE id = ?`,
      [next.text, next.list, next.position, next.priority, next.due_date, next.remind_at, next.reminded_at, next.done_at, now, id],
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

export const todoOps = [todosList, todosAdd, todosUpdate, todosDelete];
