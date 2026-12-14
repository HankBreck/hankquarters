import { useEffect, useRef, useState } from "react";
import type { Todo } from "../../server/ops/todos.ts";
import { Toolbar } from "../components/Toolbar.tsx";
import { call, useOp } from "../lib/api.ts";
import { useCommands } from "../lib/commands.ts";
import { contextMenu } from "../lib/desktop.ts";

type Lists = { today: Todo[]; backlog: Todo[] };
type ListName = keyof Lists;

const DRAFT_KEY = "hq.today.draft";
const other = (list: ListName): ListName => (list === "today" ? "backlog" : "today");

export function Today() {
  const { data, error, refetch, mutate } = useOp<Lists>("todos.list", {}, ["todos"]);
  // The draft survives reloads, including the one an upgrade triggers.
  const [draft, setDraftState] = useState(() => localStorage.getItem(DRAFT_KEY) ?? "");
  const [selected, setSelected] = useState<number>();
  const [editing, setEditing] = useState<number>();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const all = data ? [...data.today, ...data.backlog] : [];

  const setDraft = (v: string) => {
    setDraftState(v);
    localStorage.setItem(DRAFT_KEY, v);
  };

  /** Shows the change at once, sends it, and falls back to the server's state if it fails. */
  async function change(update: (lists: Lists) => Lists, op: string, input: unknown) {
    mutate(update);
    try {
      await call(op, input);
    } catch {
      refetch();
    }
  }

  const patch = (id: number, fields: Partial<Todo>) => (lists: Lists): Lists => ({
    today: lists.today.map((t) => (t.id === id ? { ...t, ...fields } : t)),
    backlog: lists.backlog.map((t) => (t.id === id ? { ...t, ...fields } : t)),
  });

  const toggle = (t: Todo) =>
    change(patch(t.id, { done_at: t.done_at ? null : new Date().toISOString() }), "todos.update", { id: t.id, done: !t.done_at });

  const move = (t: Todo) =>
    change(
      (lists) => ({
        ...lists,
        [t.list]: lists[t.list].filter((x) => x.id !== t.id),
        [other(t.list)]: [...lists[other(t.list)], { ...t, list: other(t.list) }],
      }),
      "todos.update",
      { id: t.id, list: other(t.list) },
    );

  const remove = (t: Todo) => {
    const index = all.findIndex((x) => x.id === t.id);
    setSelected(all[index + 1]?.id ?? all[index - 1]?.id);
    change(
      (lists) => ({ today: lists.today.filter((x) => x.id !== t.id), backlog: lists.backlog.filter((x) => x.id !== t.id) }),
      "todos.delete",
      { id: t.id },
    );
  };

  const rename = (t: Todo, text: string) => {
    setEditing(undefined);
    listRef.current?.focus();
    if (text.trim() && text !== t.text) change(patch(t.id, { text }), "todos.update", { id: t.id, text });
  };

  async function add(list: ListName) {
    if (!draft.trim()) return;
    const text = draft;
    setDraft("");
    await call("todos.add", { text, list });
  }

  useCommands(
    [
      {
        id: "new-todo",
        title: "New Todo",
        group: "Todos",
        shortcut: "⌘N",
        run: () => {
          location.hash = "today";
          requestAnimationFrame(() => inputRef.current?.focus());
        },
      },
    ],
    [],
  );

  function onListKey(e: React.KeyboardEvent) {
    if (editing !== undefined) return;
    const index = all.findIndex((t) => t.id === selected);
    const current = all[index];
    if (e.key === "ArrowDown") setSelected(all[Math.min(index + 1, all.length - 1)]?.id);
    else if (e.key === "ArrowUp") setSelected(all[Math.max(index - 1, 0)]?.id);
    else if (e.key === " " && current) toggle(current);
    else if (e.key === "Enter" && current) setEditing(current.id);
    else if (e.key === "Backspace" && e.metaKey && current) remove(current);
    else if (e.key === "Escape") setSelected(undefined);
    else return;
    e.preventDefault();
  }

  async function onRowMenu(e: React.MouseEvent, t: Todo) {
    setSelected(t.id);
    const picked = await contextMenu(e, [
      { id: "toggle", label: t.done_at ? "Mark as Not Done" : "Mark as Done" },
      { id: "edit", label: "Edit" },
      { id: "move", label: t.list === "today" ? "Move to Backlog" : "Move to Today" },
      { separator: true },
      { id: "delete", label: "Delete" },
    ]);
    if (picked === "toggle") toggle(t);
    if (picked === "edit") setEditing(t.id);
    if (picked === "move") move(t);
    if (picked === "delete") remove(t);
  }

  useEffect(() => {
    if (selected !== undefined && !all.some((t) => t.id === selected)) setSelected(undefined);
  }, [data]);

  const openToday = data?.today.filter((t) => !t.done_at).length ?? 0;

  return (
    <div className="page">
      <Toolbar
        title="Today"
        subtitle={new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
      />
      <div className="page-body">
        <div className="todo-page">
          <input
            ref={inputRef}
            className="field todo-input"
            placeholder="New todo — Return for Today, ⇧Return for Backlog"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") add(e.shiftKey ? "backlog" : "today");
              if (e.key === "ArrowDown" && all[0]) {
                setSelected(all[0].id);
                listRef.current?.focus();
              }
            }}
          />
          {error && <p className="error">{error}</p>}
          <div className="todo-lists" ref={listRef} tabIndex={0} onKeyDown={onListKey}>
            {(["today", "backlog"] as const).map((list) => (
              <div key={list} className="todo-group">
                <div className="group-heading">
                  {list === "today" ? "Today" : "Backlog"}
                  {list === "today" && openToday > 0 && <span className="group-count">{openToday}</span>}
                </div>
                {data?.[list].length === 0 && <div className="todo-empty">{list === "today" ? "All clear." : "Nothing parked."}</div>}
                {data?.[list].map((t) => (
                  <div
                    key={t.id}
                    className={`todo-row${t.id === selected ? " selected" : ""}${t.done_at ? " done" : ""}`}
                    onMouseDown={() => setSelected(t.id)}
                    onDoubleClick={() => setEditing(t.id)}
                    onContextMenu={(e) => onRowMenu(e, t)}
                  >
                    <button
                      role="checkbox"
                      aria-checked={!!t.done_at}
                      className="check"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => toggle(t)}
                    />
                    {editing === t.id ? (
                      <input
                        className="todo-edit"
                        autoFocus
                        defaultValue={t.text}
                        onBlur={(e) => rename(t, e.target.value)}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") rename(t, e.currentTarget.value);
                          if (e.key === "Escape") rename(t, t.text);
                        }}
                      />
                    ) : (
                      <span className="todo-text">{t.text}</span>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
