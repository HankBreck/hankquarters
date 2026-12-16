import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../server/app.ts";
import { MIGRATIONS_DIR, migrationFiles, openDb } from "../server/db.ts";
import { fireReminders, type Todo } from "../server/ops/todos.ts";
import { groupTodos, parseDue, parseRemind, placeTodo, type PlannedTodo } from "../server/todo-plan.ts";

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `hq-${name}-`));

let app: App;
beforeAll(() => {
  app = startApp({ port: 0, dataDir: tmp("todos"), release: "test" });
});
afterAll(() => app.stop());

const op = (name: string, input: unknown = {}) => app.registry.call({ db: app.db, emit: () => {}, github: {} as any }, name, input) as Promise<any>;

test("the planning migration keeps every existing todo, its text and order, with empty new fields", () => {
  const dir = tmp("migrate");
  const before = tmp("migrations");
  for (const f of migrationFiles().filter((f) => f < "009")) copyFileSync(join(MIGRATIONS_DIR, f), join(before, f));
  const old = openDb(dir, before);
  const insert = "INSERT INTO todos (text, list, position, done_at, created_at, updated_at) VALUES (?, ?, ?, ?, 't', 't')";
  old.run(insert, ["second", "today", 2, null]);
  old.run(insert, ["first", "today", 1, "2026-01-01T00:00:00Z"]);
  old.run(insert, ["parked", "backlog", 1.5, null]);
  old.close();

  const db = openDb(dir);
  const rows = db.query<Todo, []>("SELECT * FROM todos ORDER BY position").all();
  expect(rows.map((t) => [t.text, t.list, t.done_at])).toEqual([
    ["first", "today", "2026-01-01T00:00:00Z"],
    ["parked", "backlog", null],
    ["second", "today", null],
  ]);
  expect(rows.every((t) => t.priority === "none" && !t.due_date && !t.remind_at && !t.reminded_at)).toBe(true);
  db.close();
});

test("due dates and reminder times are read from the words Hank types", () => {
  const now = new Date(2026, 11, 16, 14, 30); // a Wednesday afternoon
  expect(["today", "tomorrow", "+3", "2w", "fri", "wed", "next week", "12/24", "dec 24", "1/5", "2027-02-01"].map((s) => parseDue(s, now))).toEqual([
    "2026-12-16", "2026-12-17", "2026-12-19", "2026-12-30", "2026-12-18", "2026-12-23", "2026-12-21", "2026-12-24", "2026-12-24", "2027-01-05", "2027-02-01",
  ]);
  expect([parseDue("", now), parseDue("someday", now), parseDue("2/30", now)]).toEqual([null, undefined, undefined]);

  const at = (s: string) => {
    const v = parseRemind(s, now);
    return v ? new Date(v).toLocaleString("sv-SE").slice(0, 16) : v;
  };
  expect(["10m", "in 2 hours", "1h30m", "3pm", "9am", "15:45", "tomorrow 9am", "fri evening", "tomorrow"].map(at)).toEqual([
    "2026-12-16 14:40", "2026-12-16 16:30", "2026-12-16 16:00", "2026-12-16 15:00", "2026-12-17 09:00", "2026-12-16 15:45",
    "2026-12-17 09:00", "2026-12-18 18:00", "2026-12-17 09:00",
  ]);
  expect([at(""), at("whenever"), at("25:00")]).toEqual([null, undefined, undefined]);
});

test("todos group into Overdue, Today, Upcoming and No Date, and a drop takes on its section", () => {
  const today = "2026-12-16";
  const t = (id: number, list: "today" | "backlog", position: number, due_date: string | null, done_at: string | null = null): PlannedTodo => ({
    id, list, position, due_date, done_at,
  });
  const todos = [
    t(1, "today", 1, null),
    t(2, "backlog", 2, null),
    t(3, "backlog", 3, "2026-12-10"),
    t(4, "backlog", 4, "2026-12-16"),
    t(5, "today", 5, "2026-12-20"),
    t(6, "today", 6, "2026-12-18"),
    t(7, "today", 7, "2026-12-10", "2026-12-16T10:00:00Z"),
  ];
  const g = groupTodos(todos, today);
  expect([g.overdue, g.today, g.upcoming, g.nodate].map((s) => s.map((x) => x.id))).toEqual([[3], [1, 4, 7], [6, 5], [2]]);

  expect(placeTodo(todos[1]!, "today", g.today, 1, today)).toEqual({ position: 2.5, due_date: null, list: "today" });
  expect(placeTodo(todos[4]!, "today", g.today, 0, today)).toEqual({ position: 0, due_date: today, list: "today" });
  expect(placeTodo(todos[0]!, "nodate", g.nodate, 1, today)).toEqual({ position: 3, due_date: null, list: "backlog" });
  expect(placeTodo(todos[0]!, "upcoming", g.upcoming, 1, today)).toEqual({ position: 7, due_date: "2026-12-18", list: "today" });
});

test("priority, due date and reminder are set by phrase, cleared with null, and unreadable ones refused", async () => {
  const todo = await op("todos.add", { text: "plan", priority: "high", due: "tomorrow", remind: "in 1 hour" });
  expect(todo.priority).toBe("high");
  expect(todo.due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(new Date(todo.remind_at).getTime()).toBeGreaterThan(Date.now());

  const cleared = await op("todos.update", { id: todo.id, priority: "none", due: null, remind: "" });
  expect([cleared.priority, cleared.due_date, cleared.remind_at]).toEqual(["none", null, null]);
  await expect(op("todos.update", { id: todo.id, due: "someday" })).rejects.toThrow(/due date/);
});

test("overdue and due-today todos count as today's, upcoming ones do not", async () => {
  const overdue = await op("todos.add", { text: "late", list: "backlog", due: "2020-01-01" });
  const upcoming = await op("todos.add", { text: "later", list: "today", due: "+3" });
  const { today, backlog } = await op("todos.list");
  expect(today.map((t: Todo) => t.id)).toContain(overdue.id);
  expect(backlog.map((t: Todo) => t.id)).toContain(upcoming.id);
});

test("a reminder notifies once when its time comes, skips done todos, and re-arms when moved", async () => {
  const sent: unknown[] = [];
  const ctx = { db: app.db, emit: (topic: string, data: unknown) => topic === "notify" && sent.push(data) };
  const soon = await op("todos.add", { text: "call back", remind: "1m" });
  const done = await op("todos.add", { text: "already done", remind: "1m" });
  await op("todos.update", { id: done.id, done: true });

  expect(fireReminders(ctx)).toEqual([]);
  const later = new Date(Date.now() + 2 * 60_000);
  expect(fireReminders(ctx, later)).toEqual([soon.id]);
  expect(fireReminders(ctx, later)).toEqual([]);
  expect(sent).toEqual([{ title: "Reminder", body: "call back", route: "today" }]);

  await op("todos.update", { id: soon.id, remind: "1m" });
  expect(fireReminders(ctx, new Date(Date.now() + 2 * 60_000))).toEqual([soon.id]);
});
