import type { Database } from "bun:sqlite";
import { z } from "zod";
import { defineOp, OpError } from "./registry.ts";

const List = z.enum(["today", "backlog"]);

export type Todo = {
  id: number;
  text: string;
  list: "today" | "backlog";
  position: number;
  done_at: string | null;
  created_at: string;
  updated_at: string;
};

function getTodo(db: Database, id: number): Todo {
  const row = db.query<Todo, [number]>("SELECT * FROM todos WHERE id = ?").get(id);
  if (!row) throw new OpError("not_found", `todo ${id} not found`);
  return row;
}

function nextPosition(db: Database, list: string): number {
  const row = db
    .query<{ p: number | null }, [string]>("SELECT max(position) AS p FROM todos WHERE list = ?")
    .get(list);
  return (row?.p ?? 0) + 1;
}

export const todosList = defineOp({
  name: "todos.list",
  description:
    "List todos. Open items always show; done items show only on the day they were completed, so unfinished work carries over to the next day.",
  input: z.object({}),
  handler: ({ db }) => {
    const rows = db
      .query<Todo, []>(
        `SELECT * FROM todos
         WHERE done_at IS NULL OR date(done_at, 'localtime') = date('now', 'localtime')
         ORDER BY position`,
      )
      .all();
    return {
      today: rows.filter((t) => t.list === "today"),
      backlog: rows.filter((t) => t.list === "backlog"),
    };
  },
});

export const todosAdd = defineOp({
  name: "todos.add",
  description: "Add a todo to today's list (default) or the backlog.",
  input: z.object({ text: z.string().trim().min(1), list: List.default("today") }),
  handler: ({ db, emit }, { text, list }) => {
    const now = new Date().toISOString();
    const { lastInsertRowid } = db.run(
      "INSERT INTO todos (text, list, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      [text, list, nextPosition(db, list), now, now],
    );
    const todo = getTodo(db, Number(lastInsertRowid));
    emit("todos", { action: "add", id: todo.id });
    return todo;
  },
});

export const todosUpdate = defineOp({
  name: "todos.update",
  description: "Edit a todo: change its text, mark it done or not done, move it between lists, or reorder it.",
  input: z.object({
    id: z.number().int(),
    text: z.string().trim().min(1).optional(),
    done: z.boolean().optional(),
    list: List.optional(),
    position: z.number().optional(),
  }),
  handler: ({ db, emit }, { id, text, done, list, position }) => {
    const todo = getTodo(db, id);
    const now = new Date().toISOString();
    const next = {
      text: text ?? todo.text,
      list: list ?? todo.list,
      position: position ?? (list && list !== todo.list ? nextPosition(db, list) : todo.position),
      done_at: done === undefined ? todo.done_at : done ? (todo.done_at ?? now) : null,
    };
    db.run("UPDATE todos SET text = ?, list = ?, position = ?, done_at = ?, updated_at = ? WHERE id = ?", [
      next.text,
      next.list,
      next.position,
      next.done_at,
      now,
      id,
    ]);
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

export const todoOps = [todosList, todosAdd, todosUpdate, todosDelete];
