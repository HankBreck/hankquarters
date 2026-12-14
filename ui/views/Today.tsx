import { useState } from "react";
import type { Todo } from "../../server/ops/todos.ts";
import { call, useOp } from "../lib/api.ts";

type Lists = { today: Todo[]; backlog: Todo[] };

const DRAFT_KEY = "hq.today.draft";

export function Today() {
  const { data, error } = useOp<Lists>("todos.list", {}, ["todos"]);
  // The draft survives reloads, including the one an upgrade triggers.
  const [draft, setDraftState] = useState(() => localStorage.getItem(DRAFT_KEY) ?? "");
  const setDraft = (v: string) => {
    setDraftState(v);
    localStorage.setItem(DRAFT_KEY, v);
  };

  async function add(list: "today" | "backlog") {
    if (!draft.trim()) return;
    await call("todos.add", { text: draft, list });
    setDraft("");
  }

  return (
    <div className="today">
      <header className="view-header">
        <h1>{new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</h1>
      </header>
      <input
        className="todo-input"
        placeholder="Add a todo — Enter for today, ⇧Enter for backlog"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") add(e.shiftKey ? "backlog" : "today");
        }}
        autoFocus
      />
      {error && <p className="error">{error}</p>}
      <TodoList title="Today" todos={data?.today} other="backlog" />
      <TodoList title="Backlog" todos={data?.backlog} other="today" />
    </div>
  );
}

function TodoList({ title, todos, other }: { title: string; todos?: Todo[]; other: "today" | "backlog" }) {
  const open = todos?.filter((t) => !t.done_at).length ?? 0;
  return (
    <section className="todo-list">
      <h2>
        {title} <span className="count">{open}</span>
      </h2>
      {todos?.length === 0 && <p className="empty">Nothing here.</p>}
      <ul>
        {todos?.map((t) => (
          <li key={t.id} className={t.done_at ? "done" : ""}>
            <input
              type="checkbox"
              checked={!!t.done_at}
              onChange={(e) => call("todos.update", { id: t.id, done: e.target.checked })}
            />
            <span className="text">{t.text}</span>
            <button title={`Move to ${other}`} onClick={() => call("todos.update", { id: t.id, list: other })}>
              {other === "backlog" ? "↓" : "↑"}
            </button>
            <button title="Delete" onClick={() => call("todos.delete", { id: t.id })}>
              ×
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
