import { useCallback, useEffect, useRef, useState } from "react";
import { MATCH_END, MATCH_START, titleOf } from "../../server/notes-text.ts";
import type { Note, NoteSummary } from "../../server/ops/notes.ts";
import { SearchIcon } from "../components/icons.tsx";
import { Toolbar } from "../components/Toolbar.tsx";
import { ApiError, call, onEvent, useOp } from "../lib/api.ts";
import { useCommands } from "../lib/commands.ts";
import { contextMenu } from "../lib/desktop.ts";
import { Markdown, toggleTask } from "../notes/markdown.tsx";

const SELECTED_KEY = "hq.notes.selected";
const UNSAVED_KEY = "hq.notes.unsaved";
const PREVIEW_KEY = "hq.notes.preview";
const SAVE_DELAY = 400;

/** Typing that has not reached the daemon yet, kept so a reload (an upgrade, a crash) loses nothing. */
type Unsaved = { id: number; text: string; base: string };

const readUnsaved = (): Unsaved | null => JSON.parse(localStorage.getItem(UNSAVED_KEY) ?? "null");

export function Notes() {
  const [query, setQuery] = useState("");
  const { data: notes, refetch: refetchList, mutate: mutateList } = useOp<NoteSummary[]>("notes.list", { query }, ["notes"]);
  const [selected, setSelectedState] = useState<number | undefined>(() => Number(localStorage.getItem(SELECTED_KEY)) || undefined);
  const [preview, setPreviewState] = useState(() => localStorage.getItem(PREVIEW_KEY) === "1");
  const [undo, setUndo] = useState<{ id: number; title: string }>();
  const editor = useNoteEditor(selected);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  const setSelected = (id: number | undefined) => {
    setSelectedState(id);
    if (id === undefined) localStorage.removeItem(SELECTED_KEY);
    else localStorage.setItem(SELECTED_KEY, String(id));
  };

  const setPreview = (on: boolean) => {
    setPreviewState(on);
    localStorage.setItem(PREVIEW_KEY, on ? "1" : "0");
    if (!on) requestAnimationFrame(() => textRef.current?.focus());
  };

  /** Leaving a note saves it, and quietly drops it if it was left empty. */
  async function open(id: number | undefined) {
    if (id === selected) return;
    const leaving = editor.note;
    await editor.flush();
    if (leaving && !editor.text.trim()) {
      mutateList((list) => list.filter((n) => n.id !== leaving.id));
      call("notes.delete", { id: leaving.id }).catch(refetchList);
    }
    setSelected(id);
  }

  async function create() {
    setQuery("");
    await editor.flush();
    const note = await call<Note>("notes.create", { body: "" });
    setSelected(note.id);
    setPreview(false);
    requestAnimationFrame(() => textRef.current?.focus());
  }

  async function remove(n: { id: number; title: string }) {
    const index = notes?.findIndex((x) => x.id === n.id) ?? -1;
    const next = notes?.[index + 1]?.id ?? notes?.[index - 1]?.id;
    mutateList((list) => list.filter((x) => x.id !== n.id));
    if (n.id === selected) setSelected(next);
    setUndo(n);
    await call("notes.delete", { id: n.id }).catch(refetchList);
  }

  async function restore() {
    if (!undo) return;
    setUndo(undefined);
    await call("notes.restore", { id: undo.id });
    setSelected(undo.id);
  }

  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(undefined), 6000);
    return () => clearTimeout(timer);
  }, [undo]);

  // Selection falls back to the first note when the selected one disappears from the list.
  useEffect(() => {
    if (!notes || query) return;
    if (selected === undefined || !notes.some((n) => n.id === selected)) {
      if (editor.note?.id !== selected || selected === undefined) setSelected(notes[0]?.id);
    }
  }, [notes]);

  useCommands(
    [
      { id: "new-note", title: "New Note", group: "Notes", shortcut: "⌥⌘N", run: () => ((location.hash = "notes"), create()) },
      {
        id: "find-notes",
        title: "Search Notes",
        group: "Notes",
        shortcut: "⌘F",
        run: () => {
          location.hash = "notes";
          requestAnimationFrame(() => searchRef.current?.select());
        },
      },
      { id: "toggle-preview", title: "Toggle Markdown Preview", group: "Notes", shortcut: "⇧⌘P", run: () => setPreview(!preview) },
    ],
    [preview, selected, editor.note],
  );

  // These keys only reach the view when focus is inside it, so a hidden view never handles them.
  function onViewKey(e: React.KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.altKey && e.code === "KeyN") create();
    else if (mod && !e.shiftKey && e.key === "f") searchRef.current?.select();
    else if (mod && e.shiftKey && e.key.toLowerCase() === "p") setPreview(!preview);
    else return;
    e.preventDefault();
  }

  function onListKey(e: React.KeyboardEvent) {
    if (!notes?.length) return;
    const index = notes.findIndex((n) => n.id === selected);
    const current = notes[index];
    if (e.key === "ArrowDown") open(notes[Math.min(index + 1, notes.length - 1)]?.id);
    else if (e.key === "ArrowUp") open(notes[Math.max(index - 1, 0)]?.id);
    else if ((e.key === "Enter" || e.key === "Tab") && current) preview ? setPreview(false) : textRef.current?.focus();
    else if (e.key === "Backspace" && e.metaKey && current) remove(current);
    else return;
    e.preventDefault();
  }

  async function onRowMenu(e: React.MouseEvent, n: NoteSummary) {
    open(n.id);
    const picked = await contextMenu(e, [
      { id: "pin", label: n.pinned ? "Unpin Note" : "Pin Note" },
      { separator: true },
      { id: "delete", label: "Delete" },
    ]);
    if (picked === "pin") {
      mutateList((list) => list.map((x) => (x.id === n.id ? { ...x, pinned: n.pinned ? 0 : 1 } : x)));
      call("notes.update", { id: n.id, pinned: !n.pinned }).catch(refetchList);
    }
    if (picked === "delete") remove(n);
  }

  const pinnedCount = query ? 0 : (notes?.filter((n) => n.pinned).length ?? 0);

  return (
    <div className="page" onKeyDown={onViewKey}>
      <Toolbar title="Notes" subtitle={notes ? `${notes.length} ${query ? "found" : notes.length === 1 ? "note" : "notes"}` : undefined}>
        <span className="save-state">{editor.status}</span>
        <button className="tool-button" onClick={() => setPreview(!preview)} disabled={!editor.note} aria-pressed={preview}>
          {preview ? "Edit" : "Preview"}
        </button>
        <button className="tool-button" onClick={create}>
          New Note
        </button>
      </Toolbar>
      <div className="notes">
        <div className="note-list-pane">
          <label className="search-field">
            <SearchIcon />
            <input
              ref={searchRef}
              placeholder="Search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setQuery("");
                else if (e.key === "ArrowDown" || e.key === "Enter") {
                  if (notes?.[0]) open(notes[0].id);
                  listRef.current?.focus();
                } else return;
                e.preventDefault();
              }}
            />
          </label>
          <div className="note-list" ref={listRef} tabIndex={0} onKeyDown={onListKey}>
            {notes?.length === 0 && <div className="note-list-empty">{query ? "No matches." : "No notes yet."}</div>}
            {notes?.map((n, i) => (
              <div key={n.id}>
                {i === 0 && pinnedCount > 0 && <div className="note-list-heading">Pinned</div>}
                {i === pinnedCount && pinnedCount > 0 && <div className="note-list-heading">Notes</div>}
                <div
                  className={n.id === selected ? "note-row selected" : "note-row"}
                  onMouseDown={() => open(n.id)}
                  onContextMenu={(e) => onRowMenu(e, n)}
                >
                  <div className="note-row-title">{n.id === editor.note?.id ? editor.title : n.title}</div>
                  <div className="note-row-meta">
                    <span className="note-row-date">{shortDate(n.updated_at)}</span>
                    <span className="note-row-preview">{query ? highlight(n.preview) : n.preview || "No additional text"}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="note-editor">
          {editor.conflict && (
            <div className="note-banner">
              <span>This note was changed somewhere else while you were editing.</span>
              <button className="tool-button" onClick={editor.keepMine}>
                Keep Mine
              </button>
              <button className="tool-button" onClick={editor.useTheirs}>
                Use Theirs
              </button>
            </div>
          )}
          {!editor.note ? (
            <div className="note-placeholder">{selected === undefined ? "No note selected" : ""}</div>
          ) : preview ? (
            <article className="note-preview selectable" onDoubleClick={() => setPreview(false)}>
              <Markdown source={editor.text} onToggleTask={(line) => editor.setText(toggleTask(editor.text, line))} />
            </article>
          ) : (
            <textarea
              ref={textRef}
              className="note-text"
              value={editor.text}
              spellCheck
              placeholder="Start typing — the first line is the title"
              onChange={(e) => editor.setText(e.target.value)}
              onBlur={() => editor.flush()}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  editor.flush();
                  listRef.current?.focus();
                  e.preventDefault();
                }
              }}
            />
          )}
          {undo && (
            <div className="note-toast">
              Deleted “{undo.title}”
              <button className="tool-button" onClick={restore}>
                Undo
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Holds the open note: the server's copy (`base`) and the local text. Saves after a pause in
 * typing, one save at a time, each carrying the version it was based on so a change made
 * elsewhere in the meantime surfaces as a conflict instead of being overwritten.
 */
function useNoteEditor(id: number | undefined) {
  const [note, setNote] = useState<Note>();
  const [text, setTextState] = useState("");
  const [conflict, setConflictState] = useState<Note>();
  const [status, setStatus] = useState("");
  const state = useRef({
    id,
    note,
    text,
    conflict: undefined as Note | undefined,
    saving: null as Promise<void> | null,
    timer: 0 as ReturnType<typeof setTimeout> | 0,
  });
  state.current.id = id;

  const setConflict = (value: Note | undefined) => {
    state.current.conflict = value;
    setConflictState(value);
  };

  const load = useCallback(async (noteId: number) => {
    try {
      const fresh = await call<Note>("notes.get", { id: noteId });
      if (state.current.id !== noteId) return;
      const unsaved = readUnsaved();
      const local = unsaved?.id === noteId ? unsaved : null;
      state.current.note = fresh;
      setNote(fresh);
      setConflict(undefined);
      if (local && local.text !== fresh.body) {
        state.current.text = local.text;
        setTextState(local.text);
        if (local.base !== fresh.updated_at) setConflict(fresh);
        else schedule();
      } else {
        state.current.text = fresh.body;
        setTextState(fresh.body);
      }
    } catch (err) {
      if (err instanceof ApiError && state.current.id === noteId) {
        state.current.note = undefined;
        setNote(undefined);
      }
    }
  }, []);

  async function save(): Promise<void> {
    const s = state.current;
    if (s.timer) clearTimeout(s.timer);
    s.timer = 0;
    if (s.saving) {
      await s.saving;
      return save();
    }
    const base = s.note;
    const body = s.text;
    if (!base || body === base.body || s.conflict) return;
    setStatus("Saving…");
    s.saving = (async () => {
      try {
        const saved = await call<Note>("notes.update", { id: base.id, body, expected_updated_at: base.updated_at });
        if (s.note?.id === saved.id) {
          s.note = saved;
          setNote(saved);
        }
        if (readUnsaved()?.id === saved.id && s.text === body) localStorage.removeItem(UNSAVED_KEY);
        setStatus("");
      } catch (err) {
        if (err instanceof ApiError && err.code === "conflict") {
          const theirs = await call<Note>("notes.get", { id: base.id });
          // Text only added to the end (notes.append) merges cleanly under the local edit.
          if (theirs.body.startsWith(base.body)) {
            const merged = s.text + theirs.body.slice(base.body.length);
            s.note = theirs;
            s.text = merged;
            setNote(theirs);
            setTextState(merged);
            s.timer = setTimeout(save, 0);
          } else setConflict(theirs);
          setStatus("");
        } else setStatus("Not saved — retrying");
        if (!(err instanceof ApiError)) s.timer = setTimeout(save, 2000);
      } finally {
        s.saving = null;
      }
    })();
    await s.saving;
  }

  function schedule() {
    const s = state.current;
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(save, SAVE_DELAY);
  }

  function setText(value: string) {
    const s = state.current;
    s.text = value;
    setTextState(value);
    if (s.note) localStorage.setItem(UNSAVED_KEY, JSON.stringify({ id: s.note.id, text: value, base: s.note.updated_at }));
    schedule();
  }

  async function keepMine() {
    const s = state.current;
    if (!s.conflict) return;
    const saved = await call<Note>("notes.update", { id: s.conflict.id, body: s.text });
    s.note = saved;
    setNote(saved);
    setConflict(undefined);
    localStorage.removeItem(UNSAVED_KEY);
  }

  function useTheirs() {
    const s = state.current;
    const theirs = s.conflict;
    if (!theirs) return;
    s.note = theirs;
    s.text = theirs.body;
    setNote(theirs);
    setTextState(theirs.body);
    setConflict(undefined);
    localStorage.removeItem(UNSAVED_KEY);
  }

  useEffect(() => {
    state.current.note = undefined;
    setNote(undefined);
    setConflict(undefined);
    if (id !== undefined) load(id);
  }, [id]);

  // Someone else (Claude, another window) changed the open note: take it if nothing is pending here.
  useEffect(
    () =>
      onEvent("notes", (event) => {
        const s = state.current;
        const changed = (event.data as { id?: number })?.id;
        if (changed !== s.id || s.id === undefined) return;
        if (!s.saving && !s.timer && s.note && s.text === s.note.body) load(s.id);
      }),
    [],
  );

  useEffect(() => {
    const onHide = () => state.current.timer && save();
    addEventListener("pagehide", onHide);
    return () => removeEventListener("pagehide", onHide);
  }, []);

  return { note, text, setText, flush: save, conflict, keepMine, useTheirs, status, title: titleOf(text) };
}

function highlight(preview: string) {
  return preview.split(MATCH_START).map((part, i) => {
    if (i === 0) return part;
    const [hit = "", rest = ""] = part.split(MATCH_END);
    return (
      <span key={i}>
        <mark>{hit}</mark>
        {rest}
      </span>
    );
  });
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (now.getTime() - d.getTime() < 6 * 86400_000) return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(undefined, { month: "numeric", day: "numeric", year: "2-digit" });
}
