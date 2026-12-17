import { useEffect, useRef, useState } from "react";
import type { Todo } from "../../server/ops/todos.ts";
import { type Attachment, attachmentHref, attachmentTitle, isMarkdownPath } from "../../server/todo-attachments.ts";
import { dueLabel, localDate, remindLabel } from "../../server/todo-plan.ts";
import { call, useOp } from "../lib/api.ts";
import { contextMenu, desktop } from "../lib/desktop.ts";
import { Markdown } from "../notes/markdown.tsx";

type Page = Todo & { attachments: Attachment[] };

const KIND_ICON: Record<Attachment["kind"], string> = { session: "✳︎", file: "📄", url: "🔗" };
const SAVE_DELAY = 600;

/** A todo's own page: its title, a markdown note and its attachments. */
/** `onLeave` hands the keyboard back to the list; the page stays open. */
export function TodoPage({ id, onLeave }: { id: number; onLeave: () => void }) {
  const { data, error, refetch } = useOp<Page>("todos.get", { id }, ["todos"]);
  const [viewing, setViewing] = useState<Attachment>();

  useEffect(() => setViewing(undefined), [id]);

  if (error) return <div className="todo-panel-body"><p className="error">{error}</p></div>;
  if (!data) return <div className="todo-panel-body" />;
  if (viewing) return <MarkdownFile attachment={viewing} onBack={() => setViewing(undefined)} />;

  return (
    <div className="todo-panel-body" key={id}>
      <Title todo={data} />
      <Meta todo={data} />
      <NoteBody todo={data} onLeave={onLeave} />
      <Attachments todo={data} onView={setViewing} onChange={refetch} />
    </div>
  );
}

function Title({ todo }: { todo: Page }) {
  const [text, setText] = useState(todo.text);
  useEffect(() => setText(todo.text), [todo.text]);
  const save = () => {
    if (text.trim() && text !== todo.text) call("todos.update", { id: todo.id, text });
    else setText(todo.text);
  };
  return (
    <input
      className={`todo-page-title${todo.done_at ? " done" : ""}`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          setText(todo.text);
          requestAnimationFrame(() => (e.target as HTMLInputElement).blur());
        }
      }}
    />
  );
}

function Meta({ todo }: { todo: Page }) {
  const today = localDate(new Date());
  const parts = [
    todo.done_at && "Done",
    todo.priority !== "none" && `${todo.priority[0]!.toUpperCase()}${todo.priority.slice(1)} priority`,
    todo.due_date && `Due ${dueLabel(todo.due_date, today)}`,
    todo.remind_at && `Reminder ${remindLabel(todo.remind_at)}`,
  ].filter(Boolean);
  return parts.length ? <div className="todo-page-meta">{parts.join(" · ")}</div> : null;
}

/** Rendered markdown until clicked, then its source; saves as Hank types and when he leaves it. */
function NoteBody({ todo, onLeave }: { todo: Page; onLeave: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(todo.note);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saved = useRef(todo.note);

  // Changes made elsewhere (a Claude session, another window) show unless Hank is mid-edit.
  useEffect(() => {
    if (!editing) setText(todo.note);
    saved.current = todo.note;
  }, [todo.note]);

  const flush = (value = text) => {
    clearTimeout(timer.current);
    if (value !== saved.current) {
      saved.current = value;
      call("todos.update", { id: todo.id, note: value });
    }
  };

  if (!editing && text.trim()) {
    return (
      <article className="todo-page-note note-preview selectable" onClick={(e) => !(e.target as HTMLElement).closest("a") && setEditing(true)}>
        <Markdown source={text} />
      </article>
    );
  }
  return (
    <textarea
      className="todo-page-text"
      autoFocus={editing}
      value={text}
      placeholder="Add notes — markdown works"
      onFocus={(e) => {
        setEditing(true);
        const end = e.currentTarget.value.length;
        e.currentTarget.setSelectionRange(end, end);
      }}
      onChange={(e) => {
        const value = e.target.value;
        setText(value);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => flush(value), SAVE_DELAY);
      }}
      onBlur={() => {
        flush();
        setEditing(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.currentTarget.blur();
          onLeave();
        }
      }}
      ref={(el) => {
        if (el) {
          el.style.height = "auto";
          el.style.height = `${Math.max(el.scrollHeight, 120)}px`;
        }
      }}
    />
  );
}

function detail(a: Attachment): string {
  return a.kind === "session" ? a.target : a.kind === "file" ? a.target.replace(/^\/Users\/[^/]+/, "~") : a.target;
}

function Attachments({ todo, onView, onChange }: { todo: Page; onView: (a: Attachment) => void; onChange: () => void }) {
  const [adding, setAdding] = useState("");
  const [addError, setAddError] = useState<string>();

  function open(a: Attachment) {
    if (a.kind === "file" && isMarkdownPath(a.target)) return onView(a);
    desktop?.openLink(attachmentHref(a));
  }

  const remove = (a: Attachment) => call("todos.detach", { attachment_id: a.id }).catch(onChange);

  async function onMenu(e: React.MouseEvent, a: Attachment) {
    const picked = await contextMenu(e, [
      { id: "open", label: "Open" },
      ...(a.kind === "file" ? [{ id: "open-app", label: "Open in Default App" }] : []),
      { id: "copy", label: a.kind === "session" ? "Copy Session ID" : a.kind === "file" ? "Copy Path" : "Copy Link" },
      { separator: true },
      { id: "remove", label: "Remove Attachment" },
    ]);
    if (picked === "open") open(a);
    if (picked === "open-app") desktop?.openLink(a.target);
    if (picked === "copy") navigator.clipboard.writeText(a.target);
    if (picked === "remove") remove(a);
  }

  async function add() {
    if (!adding.trim()) return;
    try {
      await call("todos.attach", { id: todo.id, attachments: [adding.trim()] });
      setAdding("");
      setAddError(undefined);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section className="todo-attachments">
      <div className="group-heading">Attachments</div>
      {todo.attachments.map((a) => {
        const body = (
          <>
            <span className="attachment-icon">{KIND_ICON[a.kind]}</span>
            <span className="attachment-text">
              <span className="attachment-title">{attachmentTitle(a)}</span>
              <span className="attachment-detail">{detail(a)}</span>
            </span>
          </>
        );
        const common = {
          className: "attachment",
          title: attachmentHref(a),
          onContextMenu: (e: React.MouseEvent) => onMenu(e, a),
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.key === "Backspace" && e.metaKey) remove(a);
          },
        };
        // In a plain browser only links can open; a file other than markdown just shows its path.
        if (!desktop && a.kind !== "file") {
          return (
            <a key={a.id} {...common} href={attachmentHref(a)} target="_blank" rel="noreferrer">
              {body}
            </a>
          );
        }
        return (
          <button key={a.id} {...common} disabled={!desktop && !isMarkdownPath(a.target)} onClick={() => open(a)}>
            {body}
          </button>
        );
      })}
      <input
        className="field attachment-add"
        placeholder="Attach a link, file path or session id (local_…)"
        value={adding}
        onChange={(e) => {
          setAdding(e.target.value);
          setAddError(undefined);
        }}
        onKeyDown={(e) => e.key === "Enter" && add()}
      />
      {addError && <p className="error">{addError}</p>}
    </section>
  );
}

function MarkdownFile({ attachment, onBack }: { attachment: Attachment; onBack: () => void }) {
  const { data, error } = useOp<{ path: string; text: string }>("todos.read_attachment", { attachment_id: attachment.id }, []);
  return (
    <div className="todo-panel-body">
      <div className="todo-file-bar">
        <button className="tool-button" onClick={onBack}>
          ‹ Back
        </button>
        <span className="todo-file-name" title={attachment.target}>
          {attachmentTitle(attachment)}
        </span>
        {desktop && (
          <button className="tool-button" onClick={() => desktop!.openLink(attachment.target)}>
            Open in App
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      {data && (
        <article className="todo-page-note note-preview selectable">
          <Markdown source={data.text} />
        </article>
      )}
    </div>
  );
}
