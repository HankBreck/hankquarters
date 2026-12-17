import { Fragment, useEffect, useRef, useState } from "react";
import type { Todo } from "../../server/ops/todos.ts";
import {
  dueLabel,
  groupTodos,
  localDate,
  parseDue,
  parseRemind,
  placeTodo,
  PRIORITIES,
  remindLabel,
  SECTIONS,
  type Priority,
  type Section,
} from "../../server/todo-plan.ts";
import { Splitter, useStoredWidth } from "../components/Splitter.tsx";
import { Toolbar } from "../components/Toolbar.tsx";
import { call, useOp } from "../lib/api.ts";
import { useCommands } from "../lib/commands.ts";
import { contextMenu } from "../lib/desktop.ts";
import type { MenuItem } from "../lib/bridge.ts";
import { TodoPage } from "./TodoPage.tsx";

type Lists = { today: Todo[]; backlog: Todo[] };
type Field = "text" | "due" | "remind";
type Drop = { id: number; section: Section; index: number };

const DRAFT_KEY = "hq.today.draft";
const PRIORITY_MARK: Record<Priority, string> = { none: "", low: "!", medium: "!!", high: "!!!" };
const PRIORITY_LABEL: Record<Priority, string> = { none: "None", low: "Low", medium: "Medium", high: "High" };
const DRAG_THRESHOLD = 4;

/** Re-renders every minute so Today, Overdue and reminder labels follow the clock. */
function useMinute() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function Today() {
  const { data, error, refetch, mutate } = useOp<Lists>("todos.list", {}, ["todos"]);
  // The draft survives reloads, including the one an upgrade triggers.
  const [draft, setDraftState] = useState(() => localStorage.getItem(DRAFT_KEY) ?? "");
  const [selected, setSelected] = useState<number>();
  const [editing, setEditing] = useState<{ id: number; field: Field }>();
  const [drop, setDrop] = useState<Drop>();
  // While open, the page beside the list follows the selected todo.
  const [pageOpen, setPageOpen] = useState(false);
  const [pageWidth, setPageWidth] = useStoredWidth("hq.today.pageWidth", 380);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const now = useMinute();
  const today = localDate(now);

  const groups = groupTodos(data ? [...data.today, ...data.backlog] : [], today);
  const shown = SECTIONS.filter((s) => s.id === "today" || s.id === "nodate" || groups[s.id].length > 0);
  const all = shown.flatMap((s) => groups[s.id]);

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

  const update = (t: Todo, fields: Partial<Todo>, input: Record<string, unknown>) =>
    change(patch(t.id, fields), "todos.update", { id: t.id, ...input });

  const toggle = (t: Todo) => update(t, { done_at: t.done_at ? null : new Date().toISOString() }, { done: !t.done_at });
  const setPriority = (t: Todo, priority: Priority) => update(t, { priority }, { priority });
  const setDue = (t: Todo, due_date: string | null) => update(t, { due_date }, { due: due_date });
  const setRemind = (t: Todo, remind_at: string | null) => update(t, { remind_at, reminded_at: null }, { remind: remind_at });

  const move = (t: Todo) => {
    const list = t.list === "today" ? "backlog" : "today";
    update(t, { list }, { list });
  };

  const remove = (t: Todo) => {
    const index = all.findIndex((x) => x.id === t.id);
    setSelected(all[index + 1]?.id ?? all[index - 1]?.id);
    change(
      (lists) => ({ today: lists.today.filter((x) => x.id !== t.id), backlog: lists.backlog.filter((x) => x.id !== t.id) }),
      "todos.delete",
      { id: t.id },
    );
  };

  const finishEdit = () => {
    setEditing(undefined);
    listRef.current?.focus();
  };

  const rename = (t: Todo, text: string) => {
    finishEdit();
    if (text.trim() && text !== t.text) update(t, { text }, { text });
  };

  /** Puts a todo at `index` of `section`'s other todos, taking that section's date or list. */
  function place(t: Todo, section: Section, items: Todo[], index: number) {
    const to = placeTodo(t, section, items, index, today);
    const input: Record<string, unknown> = { position: to.position };
    if (to.due_date !== t.due_date) input.due = to.due_date;
    if (to.list !== t.list) input.list = to.list;
    update(t, to, input);
  }

  /** ⌘↑ / ⌘↓ within a section; in a dated section only among todos due the same day. */
  function nudge(t: Todo, by: -1 | 1) {
    const section = shown.find((s) => groups[s.id].includes(t))!.id;
    const byDate = section === "overdue" || section === "upcoming";
    const peers = groups[section].filter((x) => !byDate || x.due_date === t.due_date);
    const index = peers.indexOf(t);
    const others = peers.filter((x) => x !== t);
    const target = index + by;
    if (target < 0 || target > others.length) return;
    place(t, section, others, target);
  }

  async function add(list: "today" | "backlog") {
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
    const priority = PRIORITIES[Number(e.key)];
    if (e.metaKey && e.key === "ArrowUp" && current) nudge(current, -1);
    else if (e.metaKey && e.key === "ArrowDown" && current) nudge(current, 1);
    else if (e.key === "ArrowDown") setSelected(all[Math.min(index + 1, all.length - 1)]?.id);
    else if (e.key === "ArrowUp") setSelected(all[Math.max(index - 1, 0)]?.id);
    else if (e.key === " " && current) toggle(current);
    else if (e.key === "Enter" && current) setEditing({ id: current.id, field: "text" });
    else if (e.key === "d" && current && !e.metaKey) setEditing({ id: current.id, field: "due" });
    else if (e.key === "r" && current && !e.metaKey) setEditing({ id: current.id, field: "remind" });
    else if (e.key === "o" && current && !e.metaKey) setPageOpen((open) => !open);
    else if (priority && current && !e.metaKey && !e.altKey) setPriority(current, priority);
    else if (e.key === "Backspace" && e.metaKey && current) remove(current);
    else if (e.key === "Escape" && pageOpen) setPageOpen(false);
    else if (e.key === "Escape") setSelected(undefined);
    else return;
    e.preventDefault();
  }

  async function onRowMenu(e: React.MouseEvent, t: Todo) {
    setSelected(t.id);
    const items: MenuItem[] = [
      { id: "toggle", label: t.done_at ? "Mark as Not Done" : "Mark as Done" },
      { id: "open", label: "Open Page" },
      { id: "edit", label: "Edit" },
      { separator: true },
      {
        label: "Priority",
        submenu: PRIORITIES.map((p) => ({ id: `priority:${p}`, label: PRIORITY_LABEL[p], checked: t.priority === p })),
      },
      {
        label: "Due",
        submenu: [
          { id: "due:today", label: "Today" },
          { id: "due:tomorrow", label: "Tomorrow" },
          { id: "due:next week", label: "Next Week" },
          { separator: true },
          { id: "due-other", label: "Other Date…" },
          { id: "due:", label: "No Due Date", enabled: !!t.due_date },
        ],
      },
      {
        label: "Remind Me",
        submenu: [
          { id: "remind:15m", label: "In 15 Minutes" },
          { id: "remind:1h", label: "In 1 Hour" },
          { id: "remind:evening", label: "This Evening" },
          { id: "remind:tomorrow 9am", label: "Tomorrow Morning" },
          { separator: true },
          { id: "remind-other", label: "Other Time…" },
          { id: "remind:", label: "No Reminder", enabled: !!t.remind_at },
        ],
      },
      { id: "move", label: t.list === "today" ? "Move to Backlog" : "Move to Today" },
      { separator: true },
      { id: "delete", label: "Delete" },
    ];
    const picked = await contextMenu(e, items);
    if (!picked) return;
    const [action, arg = ""] = picked.split(/:(.*)/);
    if (action === "toggle") toggle(t);
    if (action === "edit") setEditing({ id: t.id, field: "text" });
    if (action === "open") setPageOpen(true);
    if (action === "priority") setPriority(t, arg as Priority);
    if (action === "due") setDue(t, parseDue(arg) ?? null);
    if (action === "due-other") setEditing({ id: t.id, field: "due" });
    if (action === "remind") setRemind(t, parseRemind(arg) ?? null);
    if (action === "remind-other") setEditing({ id: t.id, field: "remind" });
    if (action === "move") move(t);
    if (action === "delete") remove(t);
  }

  /** Drag starts once the pointer has moved a few pixels, so a plain click still just selects. */
  function onRowPointerDown(e: React.PointerEvent<HTMLDivElement>, t: Todo) {
    if (e.button !== 0 || editing?.id === t.id || (e.target as HTMLElement).closest("button, input")) return;
    const el = e.currentTarget;
    const startY = e.clientY;
    let target: Drop | undefined;
    el.setPointerCapture(e.pointerId);
    const onMove = (m: PointerEvent) => {
      if (!target && Math.abs(m.clientY - startY) < DRAG_THRESHOLD) return;
      document.body.classList.add("dragging-todo");
      target = dropTarget(t.id, m.clientY);
      setDrop(target);
    };
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onCancel);
      document.body.classList.remove("dragging-todo");
      setDrop(undefined);
      if (target) place(t, target.section, groups[target.section].filter((x) => x.id !== t.id), target.index);
    };
    const onCancel = () => {
      target = undefined;
      onUp();
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onCancel);
  }

  function dropTarget(id: number, y: number): Drop | undefined {
    const sections = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-section]") ?? [])];
    const el = sections.findLast((s) => s.getBoundingClientRect().top <= y) ?? sections[0];
    if (!el) return undefined;
    const rows = [...el.querySelectorAll<HTMLElement>("[data-id]")].filter((r) => Number(r.dataset.id) !== id);
    const index = rows.filter((r) => {
      const rect = r.getBoundingClientRect();
      return rect.top + rect.height / 2 < y;
    }).length;
    return { id, section: el.dataset.section as Section, index };
  }

  useEffect(() => {
    if (selected !== undefined && !all.some((t) => t.id === selected)) setSelected(undefined);
  }, [data]);

  const openToday = groups.today.filter((t) => !t.done_at).length + groups.overdue.length;

  function dropIndicator(section: Section, others: Todo[], index: number) {
    const moving = all.find((t) => t.id === drop!.id)!;
    const to = placeTodo(moving, section, others, index, today);
    const label = to.due_date !== moving.due_date ? (to.due_date ? dueLabel(to.due_date, today) : "No date") : "";
    return (
      <div className="todo-drop" key="drop">
        {label && <span className="todo-drop-label">{label}</span>}
      </div>
    );
  }

  function renderRow(t: Todo, section: Section) {
    const isEditing = (field: Field) => editing?.id === t.id && editing.field === field;
    return (
      <div
        key={t.id}
        data-id={t.id}
        className={`todo-row${t.id === selected ? " selected" : ""}${t.done_at ? " done" : ""}${drop?.id === t.id ? " dragging" : ""}`}
        onMouseDown={() => setSelected(t.id)}
        onPointerDown={(e) => onRowPointerDown(e, t)}
        onClick={(e) => !(e.target as HTMLElement).closest("button, input") && setPageOpen(true)}
        onDoubleClick={() => setEditing({ id: t.id, field: "text" })}
        onContextMenu={(e) => onRowMenu(e, t)}
      >
        <button
          role="checkbox"
          aria-checked={!!t.done_at}
          className="check"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => toggle(t)}
        />
        {t.priority !== "none" && (
          <span className={`todo-priority priority-${t.priority}`} title={`${PRIORITY_LABEL[t.priority]} priority`}>
            {PRIORITY_MARK[t.priority]}
          </span>
        )}
        {isEditing("text") ? (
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
        {(t.note || !!t.attachment_count) && (
          <span className="todo-chip" title={t.attachment_count ? `${t.attachment_count} attachments` : "Has notes"}>
            {t.attachment_count ? `📎 ${t.attachment_count}` : "≡"}
          </span>
        )}
        {isEditing("due") ? (
          <WhenField
            initial={t.due_date ?? ""}
            placeholder="Due: tomorrow, +3, fri, dec 24"
            parse={(s) => parseDue(s)}
            describe={(v) => (v ? dueLabel(v, today) : "No due date")}
            onDone={(v) => {
              finishEdit();
              if (v !== undefined && v !== t.due_date) setDue(t, v);
            }}
          />
        ) : (
          t.due_date &&
          section !== "today" && (
            <span className={`todo-chip${section === "overdue" ? " overdue" : ""}`}>{dueLabel(t.due_date, today)}</span>
          )
        )}
        {isEditing("remind") ? (
          <WhenField
            initial=""
            placeholder="Remind: 10m, 3pm, tomorrow 9am"
            parse={(s) => parseRemind(s)}
            describe={(v) => (v ? remindLabel(v, now) : "No reminder")}
            onDone={(v) => {
              finishEdit();
              if (v !== undefined && v !== t.remind_at) setRemind(t, v);
            }}
          />
        ) : (
          t.remind_at && (
            <span className={`todo-chip remind${t.reminded_at ? " fired" : ""}`} title="Reminder">
              ⏰ {remindLabel(t.remind_at, now)}
            </span>
          )
        )}
      </div>
    );
  }

  return (
    <div className="page">
      <Toolbar
        title="Today"
        subtitle={now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
      />
      <div className="page-body todo-layout">
        <div className="todo-main">
          <div className="todo-page">
            <input
              ref={inputRef}
              className="field todo-input"
              placeholder="New todo — Return for Today, ⇧Return for No Date"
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
              {shown.map(({ id: section, title }) => {
                const items = groups[section];
                const others = drop ? items.filter((t) => t.id !== drop.id) : items;
                const dropHere = drop?.section === section;
                return (
                  <div key={section} className="todo-group" data-section={section}>
                    <div className="group-heading">
                      {title}
                      {section === "today" && openToday > 0 && <span className="group-count">{openToday}</span>}
                    </div>
                    {items.length === 0 && !dropHere && (
                      <div className="todo-empty">{section === "today" ? "All clear." : "Nothing parked."}</div>
                    )}
                    {items.map((t) => (
                      <Fragment key={t.id}>
                        {dropHere && t.id !== drop.id && others.indexOf(t) === drop.index && dropIndicator(section, others, drop.index)}
                        {renderRow(t, section)}
                      </Fragment>
                    ))}
                    {dropHere && drop.index === others.length && dropIndicator(section, others, drop.index)}
                  </div>
                );
              })}
            </div>
            <p className="todo-hints">
              Return edit · O page · D due date · R reminder · 0–3 priority · ⌘↑ ⌘↓ reorder · drag to move
            </p>
          </div>
        </div>
        {pageOpen && selected !== undefined && (
          <aside className="todo-panel" style={{ width: pageWidth }}>
            <Splitter width={pageWidth} onChange={setPageWidth} initial={380} min={280} max={900} edge="left" />
            <TodoPage id={selected} onLeave={() => listRef.current?.focus()} />
          </aside>
        )}
      </div>
    </div>
  );
}

/** A one-line field for a date or time typed in words, showing what it reads as it is typed. */
function WhenField<T extends string | null>({
  initial,
  placeholder,
  parse,
  describe,
  onDone,
}: {
  initial: string;
  placeholder: string;
  parse: (text: string) => T | undefined;
  describe: (value: T) => string;
  onDone: (value: T | undefined) => void;
}) {
  const [text, setText] = useState(initial);
  const closed = useRef(false);
  const value = parse(text);
  const close = (v: T | undefined) => {
    if (closed.current) return;
    closed.current = true;
    onDone(v);
  };
  return (
    <span className="when-field">
      <input
        className="when-input"
        autoFocus
        placeholder={placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => close(value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && value !== undefined) close(value);
          if (e.key === "Escape") close(undefined);
        }}
      />
      <span className={`when-preview${value === undefined ? " invalid" : ""}`}>
        {value === undefined ? "?" : describe(value)}
      </span>
    </span>
  );
}
