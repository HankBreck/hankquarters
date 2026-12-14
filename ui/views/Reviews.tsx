import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Row, RowKind } from "../../server/diff/rows.ts";
import type { GhThreadRow, PrSummary, Review, ReviewDiff, ReviewDraft, ReviewStop, ReviewThread } from "../../server/ops/reviews.ts";
import { Toolbar } from "../components/Toolbar.tsx";
import { DiffViewport } from "../diff/DiffViewport.ts";
import { call, onEvent, useOp } from "../lib/api.ts";
import { useCommands } from "../lib/commands.ts";
import { contextMenu, desktop, isDesktop } from "../lib/desktop.ts";
import { Markdown } from "../notes/markdown.tsx";

type Side = "LEFT" | "RIGHT";
type ListResult = { prs: PrSummary[]; sync: { at: string | null; error: string | null; running: boolean } };
type ThreadRef = { type: "local" | "gh" | "draft"; id: string };
type RowMeta = { path: string; thread?: ThreadRef };
type Selection =
  | { kind: "line"; path: string; side: Side; line: number; start?: number }
  | { kind: "thread"; ref: ThreadRef }
  | undefined;

const THREAD_ROW_HEIGHT = 56;
const FLASH_MS = 1400;

function routeParams() {
  const [id, query = ""] = location.hash.slice(1).split("?");
  const params = new URLSearchParams(query);
  return id === "reviews" ? { pr: params.get("pr") ?? undefined, thread: params.get("thread") ?? undefined } : {};
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const sameRef = (a: ThreadRef | undefined, b: ThreadRef | undefined) => !!a && !!b && a.type === b.type && a.id === b.id;
const PR_REF = /^(?:https:\/\/github\.com\/)?[\w.-]+\/[\w.-]+(?:#|\/pull\/)\d+/;

export function Reviews() {
  const { data: list } = useOp<ListResult>("review.list", {}, ["reviews"]);
  const [key, setKey] = useState(() => routeParams().pr ?? localStorage.getItem("hq.reviews.selected") ?? undefined);
  const [focusThread, setFocusThread] = useState(() => routeParams().thread);
  const [filter, setFilter] = useState("");
  const [opening, setOpening] = useState<string>();

  useEffect(() => {
    const onHash = () => {
      const { pr, thread } = routeParams();
      if (pr) setKey(pr);
      if (thread) setFocusThread(thread);
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (key) localStorage.setItem("hq.reviews.selected", key);
  }, [key]);

  const select = useCallback((next: string) => {
    if (location.hash.startsWith("#reviews")) history.replaceState(null, "", `#reviews?pr=${encodeURIComponent(next)}`);
    setKey(next);
  }, []);

  const sync = useCallback(() => call("review.sync").catch(() => undefined), []);

  async function openRef(ref: string) {
    setOpening(undefined);
    try {
      const review = await call<Review>("review.open", { pr: ref.trim() });
      setFilter("");
      select(review.pr.key);
    } catch (err) {
      setOpening(String((err as Error).message));
    }
  }

  useCommands([{ id: "reviews-sync", title: "Sync Pull Requests", group: "Reviews", run: sync }], []);

  const rows = useMemo(() => listRows(list?.prs ?? [], filter), [list, filter]);
  const current = list?.prs.find((p) => p.key === key);

  function onListKey(e: React.KeyboardEvent) {
    const flat = rows.filter((r) => r.pr).map((r) => r.pr!);
    const index = flat.findIndex((p) => p.key === key);
    if (e.key === "ArrowDown") select(flat[Math.min(index + 1, flat.length - 1)]?.key ?? key!);
    else if (e.key === "ArrowUp") select(flat[Math.max(index - 1, 0)]?.key ?? key!);
    else return;
    e.preventDefault();
  }

  async function onListMenu(e: React.MouseEvent, pr: PrSummary) {
    select(pr.key);
    const picked = await contextMenu(e, [
      { id: "github", label: "Open on GitHub" },
      { id: "copy", label: "Copy Link" },
      ...(isDesktop ? [{ separator: true } as const, { id: "window", label: "Open in New Window" }] : []),
    ]);
    if (picked === "github") window.open(pr.url);
    if (picked === "copy") navigator.clipboard.writeText(pr.url);
    if (picked === "window") desktop!.openWindow(`reviews?pr=${encodeURIComponent(pr.key)}&popout`);
  }

  const syncLabel = list?.sync.running ? "Syncing…" : list?.sync.error ? "Sync failed" : list?.sync.at ? `Synced ${relative(list.sync.at)}` : "";

  return (
    <div className="page">
      <Toolbar title="Reviews" subtitle={current ? `${current.repo.split("/")[1]}#${current.number}` : undefined}>
        <span className={list?.sync.error ? "sync-label error" : "sync-label"} title={list?.sync.error ?? undefined}>
          {syncLabel}
        </span>
        <button className="tool-button" onClick={sync} disabled={list?.sync.running}>
          Sync
        </button>
      </Toolbar>
      <div className="review-layout">
        <div className="pr-list-pane">
          <label className="search-field">
            <input
              value={filter}
              placeholder="Filter, or paste a PR link"
              onChange={(e) => {
                setFilter(e.target.value);
                setOpening(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && PR_REF.test(filter.trim())) openRef(filter);
                if (e.key === "Escape") setFilter("");
              }}
            />
          </label>
          {PR_REF.test(filter.trim()) && <div className="pr-open-hint">Press Return to open this PR</div>}
          {opening && <div className="pr-open-hint error">{opening}</div>}
          <div className="pr-list" tabIndex={0} onKeyDown={onListKey}>
            {list && rows.length === 0 && <div className="note-list-empty">{filter ? "No matches" : "No open pull requests"}</div>}
            {rows.map((r) =>
              r.heading ? (
                <div key={r.heading} className="note-list-heading">
                  {r.heading}
                </div>
              ) : (
                <PrRow
                  key={r.pr!.key}
                  pr={r.pr!}
                  depth={r.depth!}
                  stacked={!!r.pr!.parent && rows.some((o) => o.pr?.key === r.pr!.parent)}
                  selected={r.pr!.key === key}
                  onSelect={() => select(r.pr!.key)}
                  onMenu={(e) => onListMenu(e, r.pr!)}
                />
              ),
            )}
          </div>
        </div>
        {key ? (
          <ReviewPane key={key} prKey={key} focusThread={focusThread} onFocused={() => setFocusThread(undefined)} onSelectPr={select} />
        ) : (
          <div className="note-placeholder">No pull request selected</div>
        )}
      </div>
    </div>
  );
}

function listRows(prs: PrSummary[], filter: string): { heading?: string; pr?: PrSummary; depth?: number }[] {
  const q = filter.trim().toLowerCase();
  const matches = (p: PrSummary) => !q || PR_REF.test(q) || `${p.title} ${p.repo}#${p.number} ${p.author} ${p.head_ref}`.toLowerCase().includes(q);
  const shown = prs.filter(matches);
  const byKey = new Map(shown.map((p) => [p.key, p]));
  const children = new Map<string, PrSummary[]>();
  const roots: PrSummary[] = [];
  for (const p of shown) {
    if (p.parent && byKey.has(p.parent)) children.set(p.parent, [...(children.get(p.parent) ?? []), p]);
    else roots.push(p);
  }
  const out: { heading?: string; pr?: PrSummary; depth?: number }[] = [];
  // A straight stack stays at one depth; only a layer with several PRs on top of it indents them.
  const walk = (p: PrSummary, depth: number) => {
    out.push({ pr: p, depth });
    const kids = (children.get(p.key) ?? []).sort((a, b) => a.number - b.number);
    for (const c of kids) walk(c, depth + (kids.length > 1 ? 1 : 0));
  };
  for (const [role, heading] of [
    ["reviewer", "Review Requests"],
    ["author", "Your Pull Requests"],
    ["other", "Recently Opened"],
  ] as const) {
    const group = roots.filter((p) => p.role === role);
    if (!group.length) continue;
    out.push({ heading });
    for (const p of group) walk(p, 0);
  }
  return out;
}

const CHECK_CLASS: Record<string, string> = { SUCCESS: "ok", FAILURE: "bad", ERROR: "bad", PENDING: "wait", EXPECTED: "wait" };

function PrRow({ pr, depth, stacked, selected, onSelect, onMenu }: { pr: PrSummary; depth: number; stacked: boolean; selected: boolean; onSelect: () => void; onMenu: (e: React.MouseEvent) => void }) {
  return (
    <div
      className={`note-row pr-row${selected ? " selected" : ""}${stacked ? " stacked" : ""}`}
      style={{ marginLeft: Math.min(depth, 4) * 12 }}
      onMouseDown={onSelect}
      onContextMenu={onMenu}
    >
      <div className="note-row-title">{pr.title}</div>
      <div className="note-row-meta">
        {pr.checks && <span className={`check-dot ${CHECK_CLASS[pr.checks] ?? ""}`} title={`Checks: ${pr.checks.toLowerCase()}`} />}
        <span className="note-row-date">
          {pr.repo.split("/")[1]}#{pr.number}
        </span>
        <span className="note-row-preview">
          {pr.is_draft ? "Draft · " : ""}
          {pr.role === "reviewer" ? `${pr.author} · ` : ""}+{pr.additions} −{pr.deletions}
        </span>
        {pr.open_questions > 0 && <span className="badge">{pr.open_questions}</span>}
        {pr.drafts > 0 && <span className="badge muted" title="Draft comments for GitHub">{pr.drafts}</span>}
      </div>
    </div>
  );
}

type Built = { rows: Row[]; meta: RowMeta[]; threadRows: Map<string, number> };

/** Splices thread rows under the lines they are anchored to. */
function buildRows(diff: ReviewDiff, review: Review): Built {
  const refKey = (r: ThreadRef) => `${r.type}:${r.id}`;
  const under = new Map<string, { ref: ThreadRef; html: string }[]>();
  const add = (path: string, side: Side, line: number, ref: ThreadRef, html: string) => {
    const k = `${path}|${side}|${line}`;
    under.set(k, [...(under.get(k) ?? []), { ref, html }]);
  };
  for (const t of review.threads) {
    if (t.path && t.line && t.side && !t.outdated) add(t.path, t.side, t.line, { type: "local", id: String(t.id) }, localThreadHtml(t));
  }
  for (const d of review.drafts) {
    if (!d.outdated) add(d.path, d.side, d.line, { type: "draft", id: String(d.id) }, draftHtml(d));
  }
  for (const t of review.gh_threads) {
    if (t.line && !t.outdated) add(t.path, t.side, t.line, { type: "gh", id: t.id }, ghThreadHtml(t));
  }

  const rows: Row[] = [];
  const meta: RowMeta[] = [];
  const threadRows = new Map<string, number>();
  let path = "";
  let fileIndex = 0;
  diff.rows.forEach((row, i) => {
    if (row[0] === RowKind.File) path = diff.files[fileIndex++]?.path ?? path;
    rows.push(row);
    meta.push({ path });
    const [kind, oldNo, newNo] = row;
    const keys: string[] = [];
    if (kind === RowKind.Add || kind === RowKind.Context) keys.push(`${path}|RIGHT|${newNo}`);
    if (kind === RowKind.Del || kind === RowKind.Context) keys.push(`${path}|LEFT|${oldNo}`);
    for (const k of keys) {
      for (const t of under.get(k) ?? []) {
        threadRows.set(refKey(t.ref), rows.length);
        rows.push([RowKind.Thread, 0, 0, t.html]);
        meta.push({ path, thread: t.ref });
      }
    }
  });
  return { rows, meta, threadRows };
}

function localThreadHtml(t: ReviewThread): string {
  const last = t.messages.at(-1);
  const waiting = last?.author === "hank";
  const who = last?.author === "claude" ? "Claude" : "You";
  const count = t.messages.length > 1 ? `<span class="rt-count">${t.messages.length}</span>` : "";
  const status = waiting ? `<span class="rt-wait">Waiting for Claude…</span>` : t.resolved ? `<span class="rt-count">Resolved</span>` : "";
  return `<div class="rt rt-local${t.resolved ? " rt-resolved" : ""}"><div class="rt-head"><b class="rt-${last?.author}">${who}</b>${count}${status}</div><div class="rt-text">${escape(last?.text ?? "")}</div></div>`;
}

function draftHtml(d: ReviewDraft): string {
  return `<div class="rt rt-draft"><div class="rt-head"><b>Draft for GitHub</b><span class="rt-count">${d.author === "claude" ? "by Claude" : "by you"}</span></div><div class="rt-text">${escape(d.body)}</div></div>`;
}

function ghThreadHtml(t: GhThreadRow): string {
  const first = t.comments[0];
  const replies = t.comments.length > 1 ? `<span class="rt-count">${t.comments.length - 1} ${t.comments.length === 2 ? "reply" : "replies"}</span>` : "";
  const resolved = t.resolved ? `<span class="rt-count">Resolved</span>` : "";
  return `<div class="rt rt-gh${t.resolved ? " rt-resolved" : ""}"><div class="rt-head"><b>${escape(first?.author ?? "")}</b><span class="rt-count">on GitHub</span>${replies}${resolved}</div><div class="rt-text">${escape(first?.body ?? "")}</div></div>`;
}

function ReviewPane({
  prKey,
  focusThread,
  onFocused,
  onSelectPr,
}: {
  prKey: string;
  focusThread?: string;
  onFocused: () => void;
  onSelectPr: (key: string) => void;
}) {
  const { data: review, error, refetch } = useOp<Review>("review.get", { pr: prKey }, []);
  const [openError, setOpenError] = useState<string>();
  const [diff, setDiff] = useState<ReviewDiff>();
  const [sel, setSel] = useState<Selection>();
  // -1 until Hank goes to a stop, so ] starts at the first one.
  const [stopIndex, setStopIndex] = useState(-1);
  const [tab, setTab] = useState<"plan" | "threads" | "files" | "about">(() => (localStorage.getItem("hq.reviews.tab") as any) ?? "plan");
  const [submitting, setSubmitting] = useState(false);
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const host = useRef<HTMLDivElement>(null);
  const viewport = useRef<DiffViewport>(undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const seenMessages = useRef<Set<number>>(undefined);

  useEffect(() => {
    call("review.open", { pr: prKey })
      .then(() => refetch())
      .catch((err) => setOpenError(String(err.message ?? err)));
  }, [prKey]);

  useEffect(
    () =>
      onEvent("reviews", (event) => {
        const pr = (event.data as { pr?: string })?.pr;
        if (!pr || pr === prKey) refetch();
      }),
    [prKey, refetch],
  );

  useEffect(() => localStorage.setItem("hq.reviews.tab", tab), [tab]);

  const sha = review?.pr.synced_sha;
  useEffect(() => {
    if (!sha) return;
    call<ReviewDiff>("review.diff", { pr: prKey })
      .then(setDiff)
      .catch((err) => setOpenError(String(err.message ?? err)));
  }, [prKey, sha]);

  // Claude's new replies flash their thread rows; nothing flashes on first load.
  useEffect(() => {
    if (!review) return;
    const ids = review.threads.flatMap((t) => t.messages.filter((m) => m.author === "claude").map((m) => ({ t: t.id, m: m.id })));
    const first = seenMessages.current === undefined;
    const seen = (seenMessages.current ??= new Set());
    const changed = new Set<string>();
    for (const { t, m } of ids) {
      if (!first && !seen.has(m)) changed.add(`local:${t}`);
      seen.add(m);
    }
    if (!changed.size) return;
    setFlashing(changed);
    const timer = setTimeout(() => setFlashing(new Set()), FLASH_MS);
    return () => clearTimeout(timer);
  }, [review]);

  const built = useMemo(() => (diff && review ? buildRows(diff, review) : undefined), [diff, review]);
  const stops = review?.stops ?? [];
  const activeStop = stops[stopIndex];

  // The viewport lives outside React; these refs give its callbacks the current render's state.
  const state = useRef({ built, sel, activeStop, flashing });
  state.current = { built, sel, activeStop, flashing };

  useEffect(() => {
    viewport.current = new DiffViewport(host.current!, [], {
      threadHeight: THREAD_ROW_HEIGHT,
      rowClass: (i) => rowClass(i, state.current),
      onRowMouseDown: (i, e) => onRowDown(i, e),
      onRowContextMenu: (i, e) => onRowMenu(i, e),
    });
    return () => viewport.current?.destroy();
  }, []);

  useEffect(() => {
    if (!built || !diff) return;
    // Gutter plus monospace columns at the diff's 12px font.
    viewport.current?.setContentWidth(140 + diff.max_cols * 7.3);
    viewport.current?.setRows(built.rows);
  }, [built]);

  useEffect(() => {
    viewport.current?.refresh();
  }, [sel, activeStop, flashing]);

  // A notification or link can ask for a thread; select it once its row exists.
  useEffect(() => {
    if (!focusThread || !built) return;
    const ref: ThreadRef = { type: "local", id: focusThread };
    const row = built.threadRows.get(`local:${focusThread}`);
    setSel({ kind: "thread", ref });
    if (row !== undefined) viewport.current?.reveal(row);
    else setTab("threads");
    onFocused();
  }, [focusThread, built]);

  function lineOf(i: number): Selection {
    const b = state.current.built;
    const row = b?.rows[i];
    if (!b || !row) return undefined;
    const [kind, oldNo, newNo] = row;
    if (kind === RowKind.Add || kind === RowKind.Context) return { kind: "line", path: b.meta[i]!.path, side: "RIGHT", line: newNo };
    if (kind === RowKind.Del) return { kind: "line", path: b.meta[i]!.path, side: "LEFT", line: oldNo };
    return undefined;
  }

  function onRowDown(i: number, e: MouseEvent) {
    const b = state.current.built;
    if (!b) return;
    const thread = b.meta[i]?.thread;
    if (thread) {
      setSel({ kind: "thread", ref: thread });
      return;
    }
    const line = lineOf(i);
    if (!line || line.kind !== "line") return;
    const prev = state.current.sel;
    if (e.shiftKey && prev?.kind === "line" && prev.path === line.path && prev.side === line.side) {
      e.preventDefault();
      const lo = Math.min(prev.start ?? prev.line, line.line);
      const hi = Math.max(prev.line, line.line);
      setSel({ ...line, line: hi, start: lo === hi ? undefined : lo });
    } else setSel(line);
  }

  async function onRowMenu(i: number, e: MouseEvent) {
    const b = state.current.built;
    const thread = b?.meta[i]?.thread;
    if (thread) {
      setSel({ kind: "thread", ref: thread });
      if (!desktop) return;
      e.preventDefault();
      const items =
        thread.type === "draft"
          ? [{ id: "delete-draft", label: "Delete Draft" }]
          : thread.type === "local"
            ? [{ id: "resolve", label: "Resolve" }]
            : [{ id: "github", label: "Open on GitHub" }];
      const picked = await desktop.contextMenu(items);
      if (picked === "delete-draft") call("review.delete_draft", { id: Number(thread.id) });
      if (picked === "resolve") call("review.resolve", { thread: Number(thread.id) });
      if (picked === "github") {
        const t = review?.gh_threads.find((g) => g.id === thread.id);
        if (t?.comments[0]) window.open(t.comments[0].url);
      }
      return;
    }
    const line = lineOf(i);
    if (!line || line.kind !== "line" || !desktop) return;
    const cur = state.current.sel;
    if (!(cur?.kind === "line" && cur.path === line.path && cur.side === line.side && line.line >= (cur.start ?? cur.line) && line.line <= cur.line)) setSel(line);
    e.preventDefault();
    const picked = await desktop.contextMenu([
      { id: "ask", label: "Ask Claude About This…" },
      { id: "draft", label: "Add Comment for GitHub…" },
      { separator: true },
      { id: "copy-path", label: "Copy Path and Line" },
    ]);
    if (picked === "ask" || picked === "draft") {
      setComposeMode(picked);
      requestAnimationFrame(() => composer.current?.focus());
    }
    if (picked === "copy-path") navigator.clipboard.writeText(`${line.path}:${line.line}`);
  }

  const [composeMode, setComposeMode] = useState<"ask" | "draft">("ask");
  const [text, setText] = useState("");
  const [sendError, setSendError] = useState<string>();

  function rowOfStop(stop: ReviewStop): number | undefined {
    const b = state.current.built;
    if (!b) return undefined;
    let fallback: number | undefined;
    for (let i = 0; i < b.rows.length; i++) {
      if (b.meta[i]!.path !== stop.path) continue;
      const [kind, , newNo] = b.rows[i]!;
      if (fallback === undefined && kind === RowKind.File) fallback = i;
      if ((kind === RowKind.Add || kind === RowKind.Context) && newNo >= stop.start_line && newNo <= stop.end_line) return i;
    }
    return fallback;
  }

  function goToStop(index: number) {
    const stop = stops[index];
    if (!stop) return;
    setStopIndex(index);
    const row = rowOfStop(stop);
    if (row !== undefined) {
      viewport.current?.reveal(row);
      setSel(lineOf(row));
    }
  }

  function jumpToRef(ref: ThreadRef) {
    setSel({ kind: "thread", ref });
    const row = built?.threadRows.get(`${ref.type}:${ref.id}`);
    if (row !== undefined) viewport.current?.reveal(row);
  }

  function jumpToFile(path: string) {
    const index = diff?.files.find((f) => f.path === path)?.row;
    if (index !== undefined) viewport.current?.reveal(index);
  }

  function moveLine(delta: 1 | -1) {
    const b = built;
    if (!b) return;
    let i = selectedRow() ?? (delta > 0 ? -1 : b.rows.length);
    for (i += delta; i >= 0 && i < b.rows.length; i += delta) {
      const line = lineOf(i);
      if (line) {
        setSel(line);
        viewport.current?.reveal(i);
        return;
      }
    }
  }

  function selectedRow(): number | undefined {
    if (!built || !sel) return undefined;
    for (let i = 0; i < built.rows.length; i++) {
      if (sel.kind === "thread" && sameRef(built.meta[i]!.thread, sel.ref)) return i;
      const l = sel.kind === "line" ? lineOf(i) : undefined;
      if (sel.kind === "line" && l?.kind === "line" && l.path === sel.path && l.side === sel.side && l.line === sel.line) return i;
    }
    return undefined;
  }

  function onDiffKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "j") moveLine(1);
    else if (e.key === "ArrowUp" || e.key === "k") moveLine(-1);
    else if (e.key === "]") goToStop(Math.min(stopIndex + 1, stops.length - 1));
    else if (e.key === "[" && stopIndex > 0) goToStop(stopIndex - 1);
    else if (e.key === "Enter") composer.current?.focus();
    else if (e.key === "Escape") setSel(undefined);
    else return;
    e.preventDefault();
  }

  const selectedThread = sel?.kind === "thread" && sel.ref.type === "local" ? review?.threads.find((t) => String(t.id) === sel.ref.id) : undefined;
  const selectedGh = sel?.kind === "thread" && sel.ref.type === "gh" ? review?.gh_threads.find((t) => t.id === sel.ref.id) : undefined;
  const selectedDraft = sel?.kind === "thread" && sel.ref.type === "draft" ? review?.drafts.find((d) => String(d.id) === sel.ref.id) : undefined;

  async function send(mode: "ask" | "draft") {
    const body = text.trim();
    if (!body || !review) return;
    setText("");
    setSendError(undefined);
    try {
      if (selectedThread) {
        await call("review.comment", { thread: selectedThread.id, text: body, author: "hank" });
      } else if (sel?.kind === "line" && mode === "draft") {
        const { id } = await call<{ id: number }>("review.draft", {
          pr: prKey,
          path: sel.path,
          side: sel.side,
          line: sel.line,
          start_line: sel.start,
          body,
          author: "hank",
        });
        setSel({ kind: "thread", ref: { type: "draft", id: String(id) } });
      } else {
        const anchor = sel?.kind === "line" ? { path: sel.path, side: sel.side, line: sel.line, start_line: sel.start } : {};
        const { thread } = await call<{ thread: number }>("review.comment", { pr: prKey, ...anchor, text: body, author: "hank" });
        setSel({ kind: "thread", ref: { type: "local", id: String(thread) } });
      }
      setComposeMode("ask");
    } catch (err) {
      setText(body);
      setSendError(String((err as Error).message));
    }
  }

  useCommands(
    review
      ? [
          { id: "review-submit", title: "Submit Review…", group: "Reviews", run: () => setSubmitting(true) },
          { id: "review-github", title: "Open Pull Request on GitHub", group: "Reviews", run: () => window.open(review.pr.url) },
          { id: "review-refresh", title: "Refresh This Pull Request", group: "Reviews", run: () => call("review.open", { pr: prKey, refresh: true }) },
        ]
      : [],
    [review?.pr.url],
  );

  if (openError && !review) return <div className="note-placeholder error">{openError}</div>;
  if (error) return <div className="note-placeholder error">{error}</div>;

  const pr = review?.pr;
  const composerLabel = selectedThread
    ? "Reply…"
    : sel?.kind === "line"
      ? `${composeMode === "draft" ? "Comment for GitHub on" : "Ask Claude about"} ${sel.path.split("/").at(-1)}:${sel.start ? `${sel.start}–` : ""}${sel.line}…`
      : "Ask Claude about this pull request…";
  const showComposer = !selectedGh && !selectedDraft;

  return (
    <div className="review-pane">
      <div className="review-main">
        {pr && (
          <div className="pr-header">
            <div className="pr-title-row">
              <div className="pr-title">{pr.title}</div>
              <button className="tool-button" onClick={() => window.open(pr.url)}>
                GitHub
              </button>
              <button className="tool-button primary" onClick={() => setSubmitting(true)}>
                Submit Review{review!.drafts.length ? ` (${review!.drafts.length})` : ""}…
              </button>
            </div>
            <div className="pr-meta">
              <span>
                {pr.repo}#{pr.number}
              </span>
              <span>{pr.author}</span>
              <span className="mono">
                {pr.head_ref} → {pr.base_ref}
              </span>
              <span>
                <span className="plus">+{pr.additions}</span> <span className="minus">−{pr.deletions}</span>
              </span>
              {pr.checks && (
                <span>
                  <span className={`check-dot ${CHECK_CLASS[pr.checks] ?? ""}`} /> {pr.checks.toLowerCase()}
                </span>
              )}
              {pr.is_draft ? <span className="chip">Draft</span> : null}
              {pr.state !== "OPEN" && <span className="chip">{pr.state.toLowerCase()}</span>}
            </div>
            {review!.stack.length > 1 && (
              <div className="stack-tabs">
                {review!.stack.map((s, i) => (
                  <button key={s.key} className={s.key === prKey ? "stack-tab selected" : "stack-tab"} onClick={() => onSelectPr(s.key)} title={s.title}>
                    <span className="stack-num">{i + 1}</span>#{s.number} {s.title}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="review-diff" ref={host} tabIndex={0} onKeyDown={onDiffKey} />
        {!diff && <div className="review-loading">{pr?.synced_at ? "Loading diff…" : "Fetching from GitHub…"}</div>}
      </div>
      <aside className="inspector">
        <div className="inspector-focus">
          {selectedThread && <LocalThread thread={selectedThread} />}
          {selectedGh && <GhThread thread={selectedGh} />}
          {selectedDraft && <DraftEditor key={selectedDraft.id} draft={selectedDraft} onDeleted={() => setSel(undefined)} />}
          {showComposer && (
            <div className="inspector-composer">
              <textarea
                ref={composer}
                rows={2}
                value={text}
                placeholder={composerLabel}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send(e.metaKey ? "draft" : composeMode);
                  }
                  if (e.key === "Escape") {
                    e.currentTarget.blur();
                    host.current?.focus();
                  }
                }}
              />
              {sendError && <div className="composer-hint error">{sendError}</div>}
              <div className="composer-hint">
                {selectedThread
                  ? "Return replies"
                  : sel?.kind === "line"
                    ? composeMode === "draft"
                      ? "Return adds a draft for GitHub"
                      : "Return asks Claude · ⌘Return drafts a GitHub comment"
                    : "Select a line to ask about it · Shift-click selects a range"}
              </div>
            </div>
          )}
        </div>
        <div className="segmented">
          {(["plan", "threads", "files", "about"] as const).map((t) => (
            <button key={t} className={tab === t ? "selected" : ""} onClick={() => setTab(t)}>
              {t === "plan" ? `Plan${stops.length ? ` ${stops.filter((s) => s.done).length}/${stops.length}` : ""}` : t[0]!.toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
        <div className="inspector-list">
          {review && tab === "plan" && <PlanList stops={stops} active={stopIndex} prKey={prKey} onGo={goToStop} />}
          {review && tab === "threads" && <ThreadList review={review} selected={sel?.kind === "thread" ? sel.ref : undefined} onGo={jumpToRef} />}
          {review && tab === "files" && (
            <div>
              {review.files.map((f) => (
                <div key={f.path} className="file-item" onMouseDown={() => jumpToFile(f.path)}>
                  <span className="file-item-name" title={f.path}>
                    <span className="file-dir">{f.path.split("/").slice(0, -1).join("/")}/</span>
                    {f.path.split("/").at(-1)}
                  </span>
                  <span className="plus">+{f.additions}</span>
                  <span className="minus">−{f.deletions}</span>
                </div>
              ))}
            </div>
          )}
          {review && tab === "about" && (
            <div className="md pr-body">{review.pr.body.trim() ? <Markdown source={review.pr.body} /> : <span className="muted">No description.</span>}</div>
          )}
        </div>
      </aside>
      {submitting && review && <SubmitSheet review={review} onClose={() => setSubmitting(false)} />}
    </div>
  );
}

function rowClass(i: number, s: { built?: Built; sel: Selection; activeStop?: ReviewStop; flashing: Set<string> }): string {
  const b = s.built;
  if (!b) return "";
  const meta = b.meta[i]!;
  const [kind, oldNo, newNo] = b.rows[i]!;
  let cls = "";
  if (meta.thread) {
    if (s.sel?.kind === "thread" && sameRef(meta.thread, s.sel.ref)) cls += " sel";
    if (s.flashing.has(`${meta.thread.type}:${meta.thread.id}`)) cls += " flash";
    return cls;
  }
  if (s.sel?.kind === "line" && s.sel.path === meta.path) {
    const n = s.sel.side === "RIGHT" ? (kind === RowKind.Add || kind === RowKind.Context ? newNo : 0) : kind === RowKind.Del || kind === RowKind.Context ? oldNo : 0;
    if (n && n >= (s.sel.start ?? s.sel.line) && n <= s.sel.line) cls += " sel";
  }
  if (s.activeStop && s.activeStop.path === meta.path && (kind === RowKind.Add || kind === RowKind.Context) && newNo >= s.activeStop.start_line && newNo <= s.activeStop.end_line) {
    cls += " in-stop";
  }
  return cls;
}

function Messages({ messages }: { messages: { author: string; body: string; created_at: string; url?: string }[] }) {
  return (
    <>
      {messages.map((m, i) => (
        <div key={i} className={`comment comment-${m.author === "claude" ? "claude" : "other"}`}>
          <div className="comment-author">
            {m.author === "hank" ? "You" : m.author === "claude" ? "Claude" : m.author}
            <span>{relative(m.created_at)}</span>
          </div>
          <div className="md">
            <Markdown source={m.body} />
          </div>
        </div>
      ))}
    </>
  );
}

function LocalThread({ thread }: { thread: ReviewThread }) {
  const waiting = thread.messages.at(-1)?.author === "hank";
  return (
    <div className="inspector-thread">
      <div className="inspector-thread-head">
        <span>{thread.path ? `${thread.path.split("/").at(-1)}:${thread.line}` : "Whole pull request"}</span>
        {thread.outdated ? <span className="chip">Outdated</span> : null}
        <button className="tool-button" onClick={() => call("review.resolve", { thread: thread.id, resolved: !thread.resolved })}>
          {thread.resolved ? "Reopen" : "Resolve"}
        </button>
      </div>
      <Messages messages={thread.messages.map((m) => ({ author: m.author, body: m.text, created_at: m.created_at }))} />
      {waiting && <div className="comment-waiting">Waiting for Claude…</div>}
    </div>
  );
}

function GhThread({ thread }: { thread: GhThreadRow }) {
  return (
    <div className="inspector-thread">
      <div className="inspector-thread-head">
        <span>
          {thread.path.split("/").at(-1)}:{thread.line ?? "outdated"}
        </span>
        {thread.resolved && <span className="chip">Resolved</span>}
        <button className="tool-button" onClick={() => window.open(thread.comments[0]?.url)}>
          Reply on GitHub
        </button>
      </div>
      <Messages messages={thread.comments} />
    </div>
  );
}

function DraftEditor({ draft, onDeleted }: { draft: ReviewDraft; onDeleted: () => void }) {
  const [body, setBody] = useState(draft.body);
  const save = () => body.trim() && body !== draft.body && call("review.edit_draft", { id: draft.id, body });
  return (
    <div className="inspector-thread">
      <div className="inspector-thread-head">
        <span>
          Draft on {draft.path.split("/").at(-1)}:{draft.line}
          {draft.author === "claude" ? " · by Claude" : ""}
        </span>
        {draft.outdated ? <span className="chip">Outdated</span> : null}
        <button
          className="tool-button"
          onClick={async () => {
            await call("review.delete_draft", { id: draft.id });
            onDeleted();
          }}
        >
          Delete
        </button>
      </div>
      <div className="inspector-composer">
        <textarea value={body} rows={4} onChange={(e) => setBody(e.target.value)} onBlur={save} />
        <div className="composer-hint">Posted to GitHub when you submit the review</div>
      </div>
    </div>
  );
}

function PlanList({ stops, active, prKey, onGo }: { stops: ReviewStop[]; active: number; prKey: string; onGo: (i: number) => void }) {
  if (!stops.length) {
    return (
      <div className="note-list-empty">
        No reading plan yet. Ask Claude to review this PR; it adds one with <code>review.set_plan</code>.
      </div>
    );
  }
  return (
    <div>
      {stops.map((s, i) => (
        <div key={s.id} className={i === active ? "stop selected" : "stop"} onMouseDown={() => onGo(i)}>
          <div className="stop-head">
            <button
              role="checkbox"
              aria-checked={!!s.done}
              className="check"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => call("review.check_stop", { pr: prKey, id: s.id, done: !s.done })}
            />
            <span className="stop-num">{i + 1}</span>
            <span className="stop-title">{s.title}</span>
          </div>
          <div className="stop-where">
            {s.path.split("/").at(-1)}:{s.start_line}–{s.end_line}
          </div>
          {i === active && (
            <div className="stop-body md">
              <Markdown source={s.why} />
              {s.look_for && (
                <>
                  <div className="stop-label">Look for</div>
                  <Markdown source={s.look_for} />
                </>
              )}
            </div>
          )}
        </div>
      ))}
      <div className="composer-hint">] and [ move between stops</div>
    </div>
  );
}

function ThreadList({ review, selected, onGo }: { review: Review; selected?: ThreadRef; onGo: (r: ThreadRef) => void }) {
  const item = (ref: ThreadRef, where: string, who: string, text: string, extra = "") => (
    <div key={`${ref.type}:${ref.id}`} className={sameRef(ref, selected) ? "thread-item selected" : "thread-item"} onMouseDown={() => onGo(ref)}>
      <div className="thread-item-head">
        <b>{who}</b> <span>{where}</span> {extra && <span className="chip">{extra}</span>}
      </div>
      <div className="thread-item-text">{text}</div>
    </div>
  );
  const where = (path: string | null, line: number | null) => (path ? `${path.split("/").at(-1)}:${line ?? "?"}` : "Whole PR");
  const open = review.threads.filter((t) => !t.resolved);
  const resolved = review.threads.filter((t) => t.resolved);
  const gh = review.gh_threads.filter((t) => !t.resolved);
  const section = (title: string, items: React.ReactNode[]) =>
    items.length ? (
      <div key={title}>
        <div className="note-list-heading">{title}</div>
        {items}
      </div>
    ) : null;
  const local = (t: ReviewThread) => {
    const last = t.messages.at(-1);
    return item({ type: "local", id: String(t.id) }, where(t.path, t.line), last?.author === "claude" ? "Claude" : "You", last?.text ?? "", t.outdated ? "Outdated" : last?.author === "hank" ? "Waiting" : "");
  };
  const all = [
    section("With Claude", open.map(local)),
    section(
      "Drafts for GitHub",
      review.drafts.map((d) => item({ type: "draft", id: String(d.id) }, where(d.path, d.line), d.author === "claude" ? "Claude" : "You", d.body, d.outdated ? "Outdated" : "")),
    ),
    section(
      "On GitHub",
      gh.map((t) => item({ type: "gh", id: t.id }, where(t.path, t.line), t.comments[0]?.author ?? "", t.comments[0]?.body ?? "", t.outdated ? "Outdated" : "")),
    ),
    section("Resolved", resolved.map(local)),
  ].filter(Boolean);
  return all.length ? <div>{all}</div> : <div className="note-list-empty">No threads yet.</div>;
}

function SubmitSheet({ review, onClose }: { review: Review; onClose: () => void }) {
  const own = review.pr.author === review.viewer;
  const [event, setEvent] = useState<"COMMENT" | "APPROVE" | "REQUEST_CHANGES">("COMMENT");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const postable = review.drafts.filter((d) => !d.outdated);

  async function submit() {
    setBusy(true);
    setError(undefined);
    try {
      const res = await call<{ url: string }>("review.submit", { pr: review.pr.key, event, body });
      setDone(res.url);
    } catch (err) {
      setError(String((err as Error).message));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="sheet" onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}>
        <div className="sheet-title">Submit Review</div>
        {done ? (
          <>
            <p>Posted to GitHub.</p>
            <div className="sheet-buttons">
              <button className="tool-button" onClick={() => window.open(done)}>
                Open on GitHub
              </button>
              <button className="tool-button primary" onClick={onClose} autoFocus>
                Done
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="segmented">
              {(
                [
                  ["COMMENT", "Comment"],
                  ["APPROVE", "Approve"],
                  ["REQUEST_CHANGES", "Request Changes"],
                ] as const
              ).map(([id, label]) => (
                <button key={id} className={event === id ? "selected" : ""} disabled={own && id !== "COMMENT"} onClick={() => setEvent(id)}>
                  {label}
                </button>
              ))}
            </div>
            <textarea className="sheet-text" autoFocus rows={5} placeholder="Summary (optional)" value={body} onChange={(e) => setBody(e.target.value)} />
            <div className="sheet-note">
              {postable.length
                ? `${postable.length} draft ${postable.length === 1 ? "comment" : "comments"} will be posted as ${review.viewer}.`
                : "No draft comments; only the summary is posted."}
              {review.drafts.length > postable.length && ` ${review.drafts.length - postable.length} outdated drafts stay here.`}
            </div>
            {error && <div className="sheet-note error">{error}</div>}
            <div className="sheet-buttons">
              <button className="tool-button" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button className="tool-button primary" onClick={submit} disabled={busy || (event === "COMMENT" && !body.trim() && !postable.length)}>
                {busy ? "Posting…" : "Submit"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function relative(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
