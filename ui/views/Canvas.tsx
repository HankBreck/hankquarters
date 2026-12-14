import { useEffect, useRef, useState } from "react";
import type { RenderedBlock } from "../../server/canvas/blocks.ts";
import type { Canvas as CanvasDoc, CanvasSummary, Comment } from "../../server/ops/canvas.ts";
import { BlockBody, blockText } from "../canvas/blocks.tsx";
import { Toolbar } from "../components/Toolbar.tsx";
import { call, onEvent, useOp } from "../lib/api.ts";
import { useCommands } from "../lib/commands.ts";
import { contextMenu, desktop, isDesktop } from "../lib/desktop.ts";
import { Markdown } from "../notes/markdown.tsx";

const FLASH_MS = 1400;

function routeCanvas(): string | undefined {
  const [id, query = ""] = location.hash.slice(1).split("?");
  return id === "canvas" ? (new URLSearchParams(query).get("c") ?? undefined) : undefined;
}

const isPopout = () => new URLSearchParams(location.hash.split("?")[1] ?? "").has("popout");

export function Canvas() {
  const { data: canvases } = useOp<CanvasSummary[]>("canvas.list", {}, ["canvas"]);
  const [slug, setSlug] = useState(() => routeCanvas() ?? localStorage.getItem("hq.canvas.selected") ?? undefined);
  const [popout] = useState(isPopout);

  useEffect(() => {
    const onHash = () => {
      const next = routeCanvas();
      if (next) setSlug(next);
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (slug) localStorage.setItem("hq.canvas.selected", slug);
  }, [slug]);

  // Falls back to the newest canvas when nothing (or a deleted one) is selected.
  useEffect(() => {
    if (canvases && !popout && (!slug || !canvases.some((c) => c.slug === slug))) setSlug(canvases[0]?.slug);
  }, [canvases]);

  const select = (next: string) => {
    if (location.hash.startsWith("#canvas")) history.replaceState(null, "", `#canvas?c=${next}`);
    setSlug(next);
  };

  async function onListMenu(e: React.MouseEvent, c: CanvasSummary) {
    select(c.slug);
    const picked = await contextMenu(e, [
      ...(isDesktop ? [{ id: "window", label: "Open in New Window" }, { separator: true } as const] : []),
      { id: "delete", label: "Delete" },
    ]);
    if (picked === "window") desktop!.openWindow(`canvas?c=${c.slug}`);
    if (picked === "delete") call("canvas.delete", { canvas: c.slug });
  }

  function onListKey(e: React.KeyboardEvent) {
    if (!canvases?.length) return;
    const index = canvases.findIndex((c) => c.slug === slug);
    if (e.key === "ArrowDown") select(canvases[Math.min(index + 1, canvases.length - 1)]!.slug);
    else if (e.key === "ArrowUp") select(canvases[Math.max(index - 1, 0)]!.slug);
    else if (e.key === "Backspace" && e.metaKey && slug) call("canvas.delete", { canvas: slug });
    else return;
    e.preventDefault();
  }

  useCommands(
    isDesktop && slug ? [{ id: "canvas-window", title: "Open Canvas in New Window", group: "Canvas", run: () => desktop!.openWindow(`canvas?c=${slug}`) }] : [],
    [slug],
  );

  const current = canvases?.find((c) => c.slug === slug);

  return (
    <div className="page">
      <Toolbar title={popout && current ? current.title : "Canvas"} subtitle={!popout && current ? current.title : undefined} />
      <div className={popout ? "canvas-layout popout-doc" : "canvas-layout"}>
        {!popout && (
          <div className="canvas-list" tabIndex={0} onKeyDown={onListKey}>
            {canvases?.length === 0 && (
              <div className="note-list-empty">
                No canvases yet. Claude makes them with <code>canvas.put</code>.
              </div>
            )}
            {canvases?.map((c) => (
              <div
                key={c.slug}
                className={c.slug === slug ? "note-row selected" : "note-row"}
                onMouseDown={() => select(c.slug)}
                onContextMenu={(e) => onListMenu(e, c)}
              >
                <div className="note-row-title">
                  {c.title}
                  {c.open_questions > 0 && <span className="badge">{c.open_questions}</span>}
                </div>
                <div className="note-row-meta">
                  <span className="note-row-date">{relative(c.updated_at)}</span>
                  <span className="note-row-preview">
                    {c.blocks} {c.blocks === 1 ? "block" : "blocks"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
        {slug ? <Document key={slug} slug={slug} /> : <div className="note-placeholder">No canvas selected</div>}
      </div>
    </div>
  );
}

function Document({ slug }: { slug: string }) {
  const { data: doc, error, mutate, refetch } = useOp<CanvasDoc>("canvas.get", { canvas: slug }, []);
  const [selected, setSelected] = useState<string>();
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const [tables, setTables] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState("");
  const seen = useRef(new Map<string, string>());
  // Blocks Hank just changed himself, which should not flash when the server echoes them back.
  const ownEdits = useRef(new Map<string, number>());
  const composer = useRef<HTMLTextAreaElement>(null);

  // Only this canvas's events refetch it, so a busy canvas elsewhere costs nothing here.
  useEffect(
    () =>
      onEvent("canvas", (event) => {
        if ((event.data as { canvas?: string })?.canvas === slug) refetch();
      }),
    [slug, refetch],
  );

  // Blocks whose timestamp moved since the last render flash, so a live patch is easy to spot.
  useEffect(() => {
    if (!doc) return;
    const changed = new Set<string>();
    const firstLoad = seen.current.size === 0;
    for (const b of doc.blocks) {
      const own = (ownEdits.current.get(b.id) ?? 0) > Date.now();
      if (!firstLoad && !own && seen.current.get(b.id) !== b.updated_at) changed.add(b.id);
      seen.current.set(b.id, b.updated_at);
    }
    if (!changed.size) return;
    setFlashing(changed);
    const timer = setTimeout(() => setFlashing(new Set()), FLASH_MS);
    return () => clearTimeout(timer);
  }, [doc]);

  if (error) return <div className="note-placeholder error">{error}</div>;
  if (!doc) return <div className="canvas-doc" />;

  const threads = new Map<string | null, Comment[]>();
  const blockIds = new Set(doc.blocks.map((b) => b.id));
  for (const c of doc.comments) {
    const key = c.block && blockIds.has(c.block) ? c.block : null;
    threads.set(key, [...(threads.get(key) ?? []), c]);
  }
  const target = doc.blocks.find((b) => b.id === selected);

  async function ask() {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    const optimistic: Comment = { id: -Date.now(), canvas: slug, block: target?.id ?? null, author: "hank", text, created_at: new Date().toISOString() };
    mutate((d) => ({ ...d, comments: [...d.comments, optimistic] }));
    await call("canvas.comment", { canvas: slug, block: target?.id, text, author: "hank" }).catch(refetch);
  }

  function check(block: RenderedBlock, item: string, done: boolean) {
    mutate((d) => ({
      ...d,
      blocks: d.blocks.map((b) =>
        b.id === block.id && b.type === "checklist"
          ? { ...b, items: b.items.map((i) => (i.id === item ? { ...i, done } : i)), updated_at: `${b.updated_at}~` }
          : b,
      ),
    }));
    ownEdits.current.set(block.id, Date.now() + 2000);
    call("canvas.check", { canvas: slug, block: block.id, item, done }).catch(refetch);
  }

  async function onBlockMenu(e: React.MouseEvent, b: RenderedBlock) {
    setSelected(b.id);
    const picked = await contextMenu(e, [
      { id: "ask", label: "Ask Claude About This…" },
      { id: "copy", label: "Copy" },
      ...(b.type === "chart" ? [{ id: "table", label: tables.has(b.id) ? "Show as Chart" : "Show as Table" }] : []),
    ]);
    if (picked === "ask") requestAnimationFrame(() => composer.current?.focus());
    if (picked === "copy") navigator.clipboard.writeText(blockText(b));
    if (picked === "table") {
      const next = new Set(tables);
      next.has(b.id) ? next.delete(b.id) : next.add(b.id);
      setTables(next);
    }
  }

  return (
    <div className="canvas-doc" onMouseDown={(e) => e.target === e.currentTarget && setSelected(undefined)}>
      <div className="canvas-scroll" onKeyDown={(e) => e.key === "Escape" && setSelected(undefined)}>
        <div className="canvas-page">
          {doc.blocks.length === 0 && <div className="note-list-empty">This canvas is empty.</div>}
          {doc.blocks.map((b) => (
            <div
              key={b.id}
              className={`block${b.id === selected ? " selected" : ""}${flashing.has(b.id) ? " flash" : ""}`}
              onMouseDown={() => setSelected(b.id)}
              onContextMenu={(e) => onBlockMenu(e, b)}
            >
              {b.title && <div className="block-title">{b.title}</div>}
              <BlockBody block={b} asTable={tables.has(b.id)} onCheck={(item, done) => check(b, item, done)} />
              {threads.get(b.id) && <Thread comments={threads.get(b.id)!} />}
            </div>
          ))}
          {threads.get(null) && (
            <div className="block">
              <div className="block-title">Discussion</div>
              <Thread comments={threads.get(null)!} />
            </div>
          )}
        </div>
      </div>
      <div className="composer">
        <textarea
          ref={composer}
          rows={1}
          value={draft}
          placeholder={target ? `Ask Claude about “${target.title ?? labelOf(target)}”…` : "Ask Claude about this canvas…"}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              ask();
            }
            if (e.key === "Escape") {
              setSelected(undefined);
              e.currentTarget.blur();
            }
          }}
        />
      </div>
    </div>
  );
}

function Thread({ comments }: { comments: Comment[] }) {
  const waiting = comments.at(-1)?.author === "hank";
  return (
    <div className="thread-box">
      {comments.map((c) => (
        <div key={c.id} className={`comment comment-${c.author}`}>
          <div className="comment-author">
            {c.author === "hank" ? "You" : "Claude"}
            <span>{relative(c.created_at)}</span>
          </div>
          <div className="md">
            <Markdown source={c.text} />
          </div>
        </div>
      ))}
      {waiting && <div className="comment-waiting">Waiting for Claude…</div>}
    </div>
  );
}

function labelOf(b: RenderedBlock): string {
  if (b.type === "markdown") return b.text.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").slice(0, 40) ?? "this block";
  return `this ${b.type}`;
}

function relative(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
