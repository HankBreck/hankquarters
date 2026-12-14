import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Row, RowKind } from "../../server/diff/rows.ts";
import type { GhThreadRow, PrSummary, Review, ReviewDiff, ReviewDraft, ReviewThread, WalkthroughDoc, WalkthroughStep, WalkthroughSummary } from "../../server/ops/reviews.ts";
import { SidebarIcon } from "../components/icons.tsx";
import { Splitter, useStoredWidth } from "../components/Splitter.tsx";
import { Toolbar } from "../components/Toolbar.tsx";
import { DiffViewport } from "../diff/DiffViewport.ts";
import { call, onEvent, useOp } from "../lib/api.ts";
import { useCommands } from "../lib/commands.ts";
import { contextMenu, desktop, isDesktop } from "../lib/desktop.ts";
import { Markdown } from "../notes/markdown.tsx";
import { WalkthroughOverview } from "./WalkthroughOverview.tsx";

type Side = "LEFT" | "RIGHT";
type ListResult = { prs: PrSummary[]; walkthroughs: WalkthroughSummary[]; sync: { at: string | null; error: string | null; running: boolean } };
type ThreadRef = { type: "local" | "gh" | "draft"; id: string };
/** Unchanged lines of the new file not shown yet; `to` is null when the file's end is not known. */
type Gap = { path: string; from: number; to: number | null; dir: "up" | "down" };
/** `left` and `right` are the old and new line numbers a row shows, so threads and selection work the same in both layouts. */
type RowMeta = { path: string; thread?: ThreadRef; gap?: Gap; left?: number; right?: number };
type Mode = "unified" | "split";
type Tab = "walkthrough" | "comments" | "files" | "about";
type FileContext = { total?: number; lines: Map<number, string> };
type ContextResult = { path: string; total: number; from: number; lines: string[] };
type Selection =
  | { kind: "line"; path: string; side: Side; line: number; start?: number }
  | { kind: "thread"; ref: ThreadRef }
  | undefined;

const THREAD_ROW_HEIGHT = 56;
const FLASH_MS = 1400;

function routeParams() {
  const [id, query = ""] = location.hash.slice(1).split("?");
  const params = new URLSearchParams(query);
  if (id !== "reviews") return {};
  const num = (k: string) => (params.has(k) ? Number(params.get(k)) : undefined);
  const path = params.get("path") ?? undefined;
  const step = params.get("step") ?? undefined;
  const thread = params.get("thread") ?? undefined;
  const focus: Focus | undefined =
    thread || step || path || params.has("walkthrough")
      ? { thread, walkthrough: params.get("walkthrough") ?? undefined, step, path, side: params.get("side") === "LEFT" ? "LEFT" : "RIGHT", line: num("line"), end: num("end") }
      : undefined;
  const pr = params.get("pr") ?? undefined;
  // A walkthrough with no PR or step named shows its overview.
  const overview = !pr && !step ? (params.get("walkthrough") ?? undefined) : undefined;
  return { pr, focus: overview ? undefined : focus, overview };
}

/** Something to bring into view once the PR is open: a thread, a walkthrough step, or a range of lines. */
type Focus = { thread?: string; walkthrough?: string; step?: string; path?: string; side: Side; line?: number; end?: number };

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const sameRef = (a: ThreadRef | undefined, b: ThreadRef | undefined) => !!a && !!b && a.type === b.type && a.id === b.id;
const PR_REF = /^(?:https:\/\/github\.com\/)?[\w.-]+\/[\w.-]+(?:#|\/pull\/)\d+/;

export function Reviews() {
  const { data: list } = useOp<ListResult>("review.list", {}, ["reviews"]);
  const [key, setKey] = useState(() => routeParams().pr ?? localStorage.getItem("hq.reviews.selected") ?? undefined);
  const [focus, setFocus] = useState(() => routeParams().focus);
  const [overview, setOverview] = useState(() => routeParams().overview);
  const [listWidth, setListWidth] = useStoredWidth("hq.reviews.listWidth", 270);
  const [listHidden, setListHidden] = useState(() => localStorage.getItem("hq.reviews.listHidden") === "1");
  useEffect(() => localStorage.setItem("hq.reviews.listHidden", listHidden ? "1" : "0"), [listHidden]);
  const [filter, setFilter] = useState("");
  const [opening, setOpening] = useState<string>();

  useEffect(() => {
    const onHash = () => {
      const params = routeParams();
      if (params.pr) setKey(params.pr);
      if (params.focus) setFocus(params.focus);
      setOverview(params.overview);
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
    setOverview(undefined);
  }, []);

  /** Opens a step's PR with the step showing; a walkthrough without a step resumes at its first unread one. */
  const openAt = useCallback((pr: string, at: Focus) => {
    select(pr);
    setFocus(at);
  }, []);

  const showOverview = useCallback((id: string) => {
    if (location.hash.startsWith("#reviews")) history.replaceState(null, "", `#reviews?walkthrough=${encodeURIComponent(id)}`);
    setOverview(id);
  }, []);

  async function openWalkthrough(id: string) {
    const doc = await call<WalkthroughDoc>("review.walkthrough", { id, check: false });
    const step = doc.steps.find((x) => !x.done && x.pr) ?? doc.steps.find((x) => x.pr);
    const pr = step?.pr ?? doc.prs[0]?.key;
    if (pr) openAt(pr, { walkthrough: id, step: step?.id, side: "RIGHT" });
  }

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

  useCommands(
    [
      { id: "reviews-sync", title: "Sync Pull Requests", group: "Reviews", run: sync },
      { id: "reviews-list", title: "Show or Hide Pull Request List", group: "Reviews", run: () => setListHidden((h) => !h) },
    ],
    [],
  );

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
        <button className={listHidden ? "tool-button icon" : "tool-button icon selected"} onClick={() => setListHidden(!listHidden)} title={listHidden ? "Show Pull Request List" : "Hide Pull Request List"}>
          <SidebarIcon />
        </button>
        <span className={list?.sync.error ? "sync-label error" : "sync-label"} title={list?.sync.error ?? undefined}>
          {syncLabel}
        </span>
        <button className="tool-button" onClick={sync} disabled={list?.sync.running}>
          Sync
        </button>
      </Toolbar>
      <div className="review-layout" style={{ gridTemplateColumns: listHidden ? "1fr" : `${listWidth}px 1fr` }}>
        <div className="pr-list-pane" hidden={listHidden}>
          <Splitter width={listWidth} onChange={setListWidth} initial={270} min={180} max={520} edge="right" />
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
            {!filter && !!list?.walkthroughs.length && (
              <>
                <div className="note-list-heading">Walkthroughs</div>
                {list.walkthroughs.map((w) => (
                  <div
                    key={w.id}
                    className="note-row pr-row walk-row"
                    onMouseDown={(e) => e.button === 0 && showOverview(w.id)}
                    onContextMenu={async (e) => {
                      const picked = await contextMenu(e, [{ id: "delete", label: "Delete Walkthrough" }]);
                      if (picked === "delete" && confirm(`Delete the walkthrough "${w.title}"? Its PRs and comments stay.`)) call("review.delete_walkthrough", { id: w.id });
                    }}
                  >
                    <div className="note-row-title">{w.title}</div>
                    <div className="note-row-meta">
                      {w.prs} PRs · {w.done}/{w.steps} steps read{w.stale ? ` · ${w.stale} stale` : ""}
                    </div>
                  </div>
                ))}
              </>
            )}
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
        {overview ? (
          <WalkthroughOverview
            key={overview}
            id={overview}
            onOpen={(pr, step) => openAt(pr, step ? { walkthrough: overview, step, side: "RIGHT" } : { walkthrough: overview, side: "RIGHT" })}
          />
        ) : key ? (
          <ReviewPane key={key} prKey={key} focus={focus} onFocused={() => setFocus(undefined)} onSelectPr={select} onOpenAt={openAt} onOverview={showOverview} />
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

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const EXPANDABLE = new Set(["modified", "renamed", "changed"]);
/** Lines of unchanged code shown above and below a walkthrough step's range. */
const STEP_CONTEXT = 25;

type Item = { row: Row; path: string; gap?: Gap };

/**
 * The diff as one list in reading order: the daemon's rows, unchanged lines fetched around the
 * hunks, and a row for each run of lines not fetched yet.
 */
function diffItems(diff: ReviewDiff, review: Review, context: Map<string, FileContext>): Item[] {
  const expandable = new Set(review.files.filter((f) => f.has_patch && EXPANDABLE.has(f.status)).map((f) => f.path));
  const items: Item[] = [];

  const gap = (path: string, lo: number, hi: number | null, offset: number, header: string | undefined) => {
    const ctx = context.get(path);
    const end = hi ?? ctx?.total ?? null;
    let headerShown = false;
    for (let n = lo; end === null || n <= end; ) {
      const html = ctx?.lines.get(n);
      if (html !== undefined) {
        items.push({ row: [RowKind.Context, n + offset, n, html], path });
        n++;
        continue;
      }
      let last: number | null = n;
      if (end === null) last = null;
      else while (last < end && !ctx?.lines.has(last + 1)) last++;
      const touchesHunk = header !== undefined && last !== null && last === end;
      const count = last === null ? "Show more lines" : `${last - n + 1} hidden ${last === n ? "line" : "lines"}`;
      const label = touchesHunk
        ? `<span class="expand-mark">↑</span>${header}<span class="expand-count">${count}</span>`
        : `<span class="expand-mark">${hi === null ? "↓" : "↕"}</span><span class="expand-count">${count}</span>`;
      items.push({ row: [RowKind.Hunk, 0, 0, label], path, gap: { path, from: n, to: last, dir: hi === null ? "down" : "up" } });
      headerShown ||= touchesHunk;
      if (last === null) break;
      n = last + 1;
    }
    // Once every line above it is shown the hunk joins the code above, except at the top of a file.
    if (header !== undefined && !headerShown && end !== null && lo > end) items.push({ row: [RowKind.Hunk, 0, 0, header], path });
  };

  let path = "";
  let fileIndex = 0;
  let prevEnd = 0;
  let trailingOffset: number | undefined;
  const finishFile = () => {
    if (trailingOffset !== undefined) gap(path, prevEnd + 1, null, trailingOffset, undefined);
    trailingOffset = undefined;
  };
  for (const row of diff.rows) {
    if (row[0] === RowKind.File) {
      finishFile();
      path = diff.files[fileIndex++]?.path ?? path;
      prevEnd = 0;
      items.push({ row, path });
      continue;
    }
    const h = row[0] === RowKind.Hunk && expandable.has(path) ? row[3].match(HUNK) : null;
    if (!h) {
      items.push({ row, path });
      continue;
    }
    const oldCount = h[2] === undefined ? 1 : Number(h[2]);
    const newCount = h[4] === undefined ? 1 : Number(h[4]);
    // A side with no lines names the line before the hunk, so its first line is one later.
    const oldFirst = oldCount === 0 ? Number(h[1]) + 1 : Number(h[1]);
    const newFirst = newCount === 0 ? Number(h[3]) + 1 : Number(h[3]);
    gap(path, prevEnd + 1, newFirst - 1, oldFirst - newFirst, row[3]);
    prevEnd = newFirst + newCount - 1;
    trailingOffset = oldFirst + oldCount - (newFirst + newCount);
  }
  finishFile();
  return items;
}

const MARK: Partial<Record<RowKind, string>> = { [RowKind.Add]: "+", [RowKind.Del]: "-", [RowKind.Context]: " " };
const HALF: Partial<Record<RowKind, string>> = { [RowKind.Add]: "sp-add", [RowKind.Del]: "sp-del", [RowKind.Context]: "sp-ctx" };

function half(row: Row | undefined, side: Side): string {
  if (!row) return `<div class="sp sp-empty"></div>`;
  const no = side === "LEFT" ? row[1] : row[2];
  return `<div class="sp ${HALF[row[0]]}"><span class="ln">${no}</span><span class="mk">${MARK[row[0]]}</span><code>${row[3]}</code></div>`;
}

/** Lays the items out unified or side by side, then puts each thread under the line it is on. */
function layout(items: Item[], review: Review, mode: Mode): Built {
  const laid: { row: Row; meta: RowMeta }[] = [];
  const lineMeta = (row: Row, path: string): RowMeta => {
    const [kind, oldNo, newNo] = row;
    return {
      path,
      left: kind === RowKind.Del || kind === RowKind.Context ? oldNo : undefined,
      right: kind === RowKind.Add || kind === RowKind.Context ? newNo : undefined,
    };
  };
  if (mode === "unified") {
    for (const it of items) laid.push({ row: it.row, meta: it.gap ? { path: it.path, gap: it.gap } : lineMeta(it.row, it.path) });
  } else {
    for (let i = 0; i < items.length; ) {
      const it = items[i]!;
      const kind = it.row[0];
      if (it.gap || (kind !== RowKind.Add && kind !== RowKind.Del && kind !== RowKind.Context)) {
        laid.push({ row: it.row, meta: { path: it.path, gap: it.gap } });
        i++;
        continue;
      }
      if (kind === RowKind.Context) {
        laid.push({ row: [RowKind.Split, it.row[1], it.row[2], half(it.row, "LEFT") + half(it.row, "RIGHT")], meta: lineMeta(it.row, it.path) });
        i++;
        continue;
      }
      // A run of removed lines followed by added lines pairs up row by row.
      const dels: Row[] = [];
      const adds: Row[] = [];
      while (items[i] && !items[i]!.gap && items[i]!.row[0] === RowKind.Del && items[i]!.path === it.path) dels.push(items[i++]!.row);
      while (items[i] && !items[i]!.gap && items[i]!.row[0] === RowKind.Add && items[i]!.path === it.path) adds.push(items[i++]!.row);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
        const l = dels[k];
        const r = adds[k];
        laid.push({
          row: [RowKind.Split, l?.[1] ?? 0, r?.[2] ?? 0, half(l, "LEFT") + half(r, "RIGHT")],
          meta: { path: it.path, left: l?.[1], right: r?.[2] },
        });
      }
    }
  }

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
  for (const { row, meta: m } of laid) {
    rows.push(row);
    meta.push(m);
    const keys = new Set<string>();
    if (m.left) keys.add(`${m.path}|LEFT|${m.left}`);
    if (m.right) keys.add(`${m.path}|RIGHT|${m.right}`);
    for (const k of keys) {
      for (const t of under.get(k) ?? []) {
        threadRows.set(`${t.ref.type}:${t.ref.id}`, rows.length);
        rows.push([RowKind.Thread, 0, 0, t.html]);
        meta.push({ path: m.path, thread: t.ref });
      }
    }
  }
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
  const last = t.comments.at(-1);
  const replies =
    t.comments.length > 1
      ? `<span class="rt-count">${t.comments.length - 1} ${t.comments.length === 2 ? "reply" : "replies"}, last by ${escape(last?.author ?? "")}</span>`
      : "";
  const resolved = t.resolved ? `<span class="rt-chip">Resolved</span>` : "";
  return `<div class="rt rt-gh${t.resolved ? " rt-resolved" : ""}"><div class="rt-head"><b>${escape(first?.author ?? "")}</b><span class="rt-count">on GitHub</span>${resolved}${replies}</div><div class="rt-text">${escape(first?.body ?? "")}</div></div>`;
}

type InRange = { local: ReviewThread[]; gh: GhThreadRow[]; drafts: ReviewDraft[] };

/** Everything said about a step's lines: GitHub threads, Hank and Claude's threads, and drafts. */
function commentsIn(review: Review, step: WalkthroughStep): InRange {
  const hit = (path: string | null, side: Side | null, line: number | null) =>
    path === step.path && side === step.side && line !== null && line >= step.start_line! && line <= step.end_line!;
  return {
    local: review.threads.filter((t) => !t.outdated && hit(t.path, t.side, t.line)),
    gh: review.gh_threads.filter((t) => !t.outdated && hit(t.path, t.side, t.line)),
    drafts: review.drafts.filter((d) => !d.outdated && hit(d.path, d.side, d.line)),
  };
}

function ReviewPane({
  prKey,
  focus,
  onFocused,
  onSelectPr,
  onOpenAt,
  onOverview,
}: {
  prKey: string;
  focus?: Focus;
  onFocused: () => void;
  onSelectPr: (key: string) => void;
  onOpenAt: (pr: string, at: Focus) => void;
  onOverview: (walkthrough: string) => void;
}) {
  const { data: review, error, refetch } = useOp<Review>("review.get", { pr: prKey }, []);
  const [openError, setOpenError] = useState<string>();
  const [diff, setDiff] = useState<ReviewDiff>();
  const [context, setContext] = useState<Map<string, FileContext>>(new Map());
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem("hq.reviews.mode") as Mode) ?? "unified");
  const [sel, setSel] = useState<Selection>();
  // -1 until Hank opens a step, so ] starts at the first one.
  const [stepIndex, setStepIndex] = useState(-1);
  const [tab, setTab] = useState<Tab>(() => {
    const saved = localStorage.getItem("hq.reviews.tab");
    return saved === "comments" || saved === "files" || saved === "about" ? saved : "walkthrough";
  });
  const [submitting, setSubmitting] = useState(false);
  const [inspectorWidth, setInspectorWidth] = useStoredWidth("hq.reviews.inspectorWidth", 330);
  // The old side's share of a split diff.
  const [split, setSplit] = useState(() => Number(localStorage.getItem("hq.reviews.split")) || 0.5);
  const splitRef = useRef(split);
  splitRef.current = split;
  useEffect(() => localStorage.setItem("hq.reviews.split", String(split)), [split]);
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const [composeMode, setComposeMode] = useState<"ask" | "draft">("ask");
  const [text, setText] = useState("");
  const [sendError, setSendError] = useState<string>();
  const host = useRef<HTMLDivElement>(null);
  const viewport = useRef<DiffViewport>(undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const seenMessages = useRef<Set<number>>(undefined);
  const fetching = useRef(new Set<string>());
  const askedContext = useRef(new Set<string>());
  /** A line to bring to the top once its row exists, after the context it needs has arrived. */
  const pending = useRef<{ path: string; side: Side; line: number; select: boolean }>(undefined);
  const [revealTick, setRevealTick] = useState(0);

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
  useEffect(() => localStorage.setItem("hq.reviews.mode", mode), [mode]);

  const sha = review?.pr.synced_sha;
  useEffect(() => {
    if (!sha) return;
    setContext(new Map());
    askedContext.current.clear();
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

  const items = useMemo(() => (diff && review ? diffItems(diff, review, context) : undefined), [diff, review?.files, context]);
  const built = useMemo(() => (items && review ? layout(items, review, mode) : undefined), [items, review, mode]);
  const [walkId, setWalkId] = useState(() => focus?.walkthrough ?? localStorage.getItem("hq.reviews.walkthrough") ?? undefined);
  const doc = review?.walkthroughs.find((w) => w.id === walkId) ?? review?.walkthroughs[0];
  useEffect(() => {
    if (doc) localStorage.setItem("hq.reviews.walkthrough", doc.id);
  }, [doc?.id]);
  const steps = doc?.steps ?? [];
  const activeStep = steps[stepIndex];
  // Only a step on this PR is highlighted in this diff.
  const localStep = activeStep?.pr === prKey ? activeStep : undefined;
  const expandable = useMemo(
    () => new Set((review?.files ?? []).filter((f) => f.has_patch && EXPANDABLE.has(f.status)).map((f) => f.path)),
    [review?.files],
  );

  // The viewport lives outside React; these refs give its callbacks the current render's state.
  const state = useRef({ built, sel, activeStep: localStep, flashing, mode });
  state.current = { built, sel, activeStep: localStep, flashing, mode };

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
    // Gutter plus monospace columns at the diff's 12px font, once per side when split.
    viewport.current?.setContentWidth(mode === "split" ? 0 : 140 + diff.max_cols * 7.3);
    viewport.current?.setRows(built.rows);
  }, [built]);

  // Split halves scroll sideways on their own: a horizontal swipe over one shifts every line on that side.
  useEffect(() => {
    const el = host.current!;
    el.style.setProperty("--sx-l", "0px");
    el.style.setProperty("--sx-r", "0px");
    if (mode !== "split" || !diff) return;
    const offsets = { l: 0, r: 0 };
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const leftWidth = rect.width * splitRef.current;
      const side = e.clientX < rect.left + leftWidth ? "l" : "r";
      const max = Math.max(0, 80 + diff.max_cols * 7.3 - (side === "l" ? leftWidth : rect.width - leftWidth));
      offsets[side] = Math.min(max, Math.max(0, offsets[side] + e.deltaX));
      el.style.setProperty(`--sx-${side}`, `${offsets[side]}px`);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [mode, diff]);

  useEffect(() => {
    viewport.current?.refresh();
  }, [sel, localStep, flashing]);

  async function fetchContext(path: string, from: number, to: number) {
    const key = `${path}:${from}:${to}`;
    if (fetching.current.has(key)) return;
    fetching.current.add(key);
    try {
      const res = await call<ContextResult>("review.context", { pr: prKey, path, from: Math.max(1, from), to });
      setContext((prev) => {
        const next = new Map(prev);
        const lines = new Map(prev.get(path)?.lines);
        res.lines.forEach((html, i) => lines.set(res.from + i, html));
        next.set(path, { total: res.total, lines });
        return next;
      });
    } catch (err) {
      setSendError(String((err as Error).message));
    } finally {
      fetching.current.delete(key);
    }
  }

  /** Fetches whatever of lines from..to of a file's new version is not shown yet. */
  function ensureContext(path: string, from: number, to: number) {
    if (!expandable.has(path)) return;
    const ctx = context.get(path);
    const end = ctx?.total === undefined ? to : Math.min(to, ctx.total);
    for (let n = Math.max(1, from); n <= end; n++) {
      if (!ctx?.lines.has(n)) return void fetchContext(path, from, to);
    }
  }

  function expandGap(gap: Gap, all: boolean) {
    if (all || (gap.to !== null && gap.to - gap.from < 40)) fetchContext(gap.path, gap.from, gap.to ?? gap.from + 4999);
    else if (gap.dir === "up" && gap.to !== null) fetchContext(gap.path, Math.max(gap.from, gap.to - 19), gap.to);
    else fetchContext(gap.path, gap.from, gap.from + 19);
  }

  const showWholeFile = (path: string) => expandable.has(path) && fetchContext(path, 1, 100_000);

  function revealLine(path: string, side: Side, line: number, select: boolean) {
    pending.current = { path, side, line, select };
    setRevealTick((t) => t + 1);
  }

  // Resolves a pending reveal once the line has a row; context fetched for it rebuilds the rows.
  useEffect(() => {
    const want = pending.current;
    if (!want || !built) return;
    const index = built.meta.findIndex((m) => m.path === want.path && (want.side === "RIGHT" ? m.right === want.line : m.left === want.line));
    if (index < 0) return;
    pending.current = undefined;
    viewport.current?.scrollToRow(Math.max(0, index - 4));
    if (want.select) setSel({ kind: "line", path: want.path, side: want.side, line: want.line });
  }, [built, revealTick]);

  // Threads Hank or Claude put on unchanged lines need those lines shown to sit under them.
  useEffect(() => {
    if (!review || !built) return;
    for (const t of review.threads) {
      if (t.outdated || !t.path || !t.line || t.side !== "RIGHT" || built.threadRows.has(`local:${t.id}`)) continue;
      const key = `${t.path}:${t.line}`;
      if (askedContext.current.has(key)) continue;
      askedContext.current.add(key);
      ensureContext(t.path, t.line - 3, t.line + 3);
    }
  }, [built]);

  // A notification, a link or Claude's review.focus asks for a thread, step or range; show it once the diff is built.
  useEffect(() => {
    if (!focus || !built || !review) return;
    onFocused();
    // A walkthrough that crossed PRs remounts this pane; keep the keyboard on the diff.
    if (!document.activeElement || document.activeElement === document.body) host.current?.focus({ preventScroll: true });
    if (focus.thread) jumpToRef({ type: "local", id: focus.thread });
    else if (focus.walkthrough || focus.step) {
      const target = review.walkthroughs.find((w) => w.id === focus.walkthrough) ?? doc;
      if (target) setWalkId(target.id);
      setTab("walkthrough");
      const index = target?.steps.findIndex((s) => s.id === focus.step) ?? -1;
      if (index >= 0) goToStep(index, target!.steps);
    } else if (focus.path && focus.line) {
      const end = Math.max(focus.end ?? focus.line, focus.line);
      if (focus.side === "RIGHT") ensureContext(focus.path, focus.line - STEP_CONTEXT, end + STEP_CONTEXT);
      revealLine(focus.path, focus.side, focus.line, false);
      setSel({ kind: "line", path: focus.path, side: focus.side, line: end, start: end > focus.line ? focus.line : undefined });
    }
  }, [focus, built]);

  function lineAt(i: number, side?: Side): Selection {
    const b = state.current.built;
    const m = b?.meta[i];
    if (!m || m.thread || m.gap) return undefined;
    if (side === "LEFT" ? m.left : side === "RIGHT" ? m.right : undefined) {
      return { kind: "line", path: m.path, side: side!, line: (side === "LEFT" ? m.left : m.right)! };
    }
    if (side) return undefined;
    if (m.right) return { kind: "line", path: m.path, side: "RIGHT", line: m.right };
    if (m.left) return { kind: "line", path: m.path, side: "LEFT", line: m.left };
    return undefined;
  }

  /** In split view the half that was clicked picks the side. */
  function sideOf(e: MouseEvent): Side | undefined {
    if (state.current.mode !== "split") return undefined;
    const halfEl = (e.target as HTMLElement).closest(".sp");
    if (!halfEl) return undefined;
    return halfEl === halfEl.parentElement?.firstElementChild ? "LEFT" : "RIGHT";
  }

  function onRowDown(i: number, e: MouseEvent) {
    const b = state.current.built;
    if (!b) return;
    const m = b.meta[i]!;
    if (m.thread) {
      setSel({ kind: "thread", ref: m.thread });
      return;
    }
    if (m.gap) {
      if (e.button === 0) expandGap(m.gap, e.altKey);
      return;
    }
    const line = lineAt(i, sideOf(e));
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
    const m = b?.meta[i];
    if (!m || !desktop) return;
    if (m.thread) {
      const thread = m.thread;
      setSel({ kind: "thread", ref: thread });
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
    if (b.rows[i]![0] === RowKind.File || m.gap) {
      e.preventDefault();
      const picked = await desktop.contextMenu([
        ...(m.gap ? [{ id: "all", label: "Show All Hidden Lines Here" }] : []),
        { id: "whole", label: "Show Whole File", enabled: expandable.has(m.path) },
        { id: "copy", label: "Copy Path" },
      ]);
      if (picked === "all" && m.gap) expandGap(m.gap, true);
      if (picked === "whole") showWholeFile(m.path);
      if (picked === "copy") navigator.clipboard.writeText(m.path);
      return;
    }
    const line = lineAt(i, sideOf(e));
    if (!line || line.kind !== "line") return;
    const cur = state.current.sel;
    if (!(cur?.kind === "line" && cur.path === line.path && cur.side === line.side && line.line >= (cur.start ?? cur.line) && line.line <= cur.line)) setSel(line);
    e.preventDefault();
    const picked = await desktop.contextMenu([
      { id: "ask", label: "Ask Claude About This…" },
      { id: "draft", label: "Add Comment for GitHub…" },
      { separator: true },
      { id: "whole", label: "Show Whole File", enabled: expandable.has(line.path) },
      { id: "copy-path", label: "Copy Path and Line" },
    ]);
    if (picked === "ask" || picked === "draft") {
      setComposeMode(picked);
      requestAnimationFrame(() => composer.current?.focus());
    }
    if (picked === "whole") showWholeFile(line.path);
    if (picked === "copy-path") navigator.clipboard.writeText(`${line.path}:${line.line}`);
  }

  function goToStep(index: number, list: WalkthroughStep[] = steps) {
    const step = list[index];
    if (!step) return;
    if (step.pr && step.pr !== prKey && doc) return onOpenAt(step.pr, { walkthrough: doc.id, step: step.id, side: "RIGHT" });
    setStepIndex(index);
    setTab("walkthrough");
    if (!step.path || !step.side || !step.start_line || !step.end_line) return;
    if (step.side === "RIGHT") ensureContext(step.path, step.start_line - STEP_CONTEXT, step.end_line + STEP_CONTEXT);
    revealLine(step.path, step.side, step.start_line, false);
  }

  function jumpToRef(ref: ThreadRef) {
    setSel({ kind: "thread", ref });
    const row = built?.threadRows.get(`${ref.type}:${ref.id}`);
    if (row !== undefined) {
      viewport.current?.reveal(row);
      return;
    }
    const t = ref.type === "local" ? review?.threads.find((x) => String(x.id) === ref.id) : undefined;
    if (t?.path && t.line && t.side && !t.outdated) {
      if (t.side === "RIGHT") ensureContext(t.path, t.line - 5, t.line + 5);
      pending.current = { path: t.path, side: t.side, line: t.line, select: false };
      setRevealTick((n) => n + 1);
    }
  }

  function jumpToFile(path: string) {
    const index = built?.meta.findIndex((m, i) => m.path === path && built.rows[i]![0] === RowKind.File);
    if (index !== undefined && index >= 0) viewport.current?.scrollToRow(index);
  }

  function selectedRow(): number | undefined {
    if (!built || !sel) return undefined;
    for (let i = 0; i < built.rows.length; i++) {
      const m = built.meta[i]!;
      if (sel.kind === "thread" && sameRef(m.thread, sel.ref)) return i;
      if (sel.kind === "line" && m.path === sel.path && (sel.side === "RIGHT" ? m.right : m.left) === sel.line) return i;
    }
    return undefined;
  }

  function moveLine(delta: 1 | -1) {
    if (!built) return;
    const side = sel?.kind === "line" ? sel.side : undefined;
    for (let i = (selectedRow() ?? (delta > 0 ? -1 : built.rows.length)) + delta; i >= 0 && i < built.rows.length; i += delta) {
      const line = lineAt(i, mode === "split" ? side : undefined) ?? lineAt(i);
      if (line) {
        setSel(line);
        viewport.current?.reveal(i);
        return;
      }
    }
  }

  const stepKeys = useRef<Record<"next" | "prev" | "toggle" | "complete", () => unknown>>({ next: () => {}, prev: () => {}, toggle: () => {}, complete: () => {} });
  const markStep = (step: WalkthroughStep, done: boolean) => doc && call("review.check_step", { walkthrough: doc.id, id: step.id, done });
  stepKeys.current = {
    next: () => stepIndex < steps.length - 1 && goToStep(stepIndex + 1),
    prev: () => stepIndex > 0 && goToStep(stepIndex - 1),
    toggle: () => activeStep && markStep(activeStep, !activeStep.done),
    complete: () => {
      if (!activeStep) return steps.length && goToStep(0);
      if (!activeStep.done) markStep(activeStep, true);
      if (stepIndex < steps.length - 1) goToStep(stepIndex + 1);
    },
  };

  // Steps move from anywhere in the reviewer, not only the focused diff, unless Hank is typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (!host.current?.offsetParent) return;
      const t = e.target as HTMLElement;
      // A focused button would otherwise take Return and Space for itself; dialogs keep them.
      if (t.closest("input, textarea, select, [contenteditable=true], .palette, .sheet")) return;
      if (e.key === "ArrowRight" || e.key === "]") stepKeys.current.next();
      else if (e.key === "ArrowLeft" || e.key === "[") stepKeys.current.prev();
      else if (e.key === "Enter") stepKeys.current.toggle();
      else if (e.key === " ") stepKeys.current.complete();
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  function onDiffKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "j") moveLine(1);
    else if (e.key === "ArrowUp" || e.key === "k") moveLine(-1);
    else if (e.key === "Enter" && sel) composer.current?.focus();
    else if (e.key === "Escape") setSel(undefined);
    else return;
    e.preventDefault();
  }

  const selectedThread = sel?.kind === "thread" && sel.ref.type === "local" ? review?.threads.find((t) => String(t.id) === sel.ref.id) : undefined;
  const selectedGh = sel?.kind === "thread" && sel.ref.type === "gh" ? review?.gh_threads.find((t) => t.id === sel.ref.id) : undefined;
  const selectedDraft = sel?.kind === "thread" && sel.ref.type === "draft" ? review?.drafts.find((d) => String(d.id) === sel.ref.id) : undefined;

  async function send(sendMode: "ask" | "draft") {
    const body = text.trim();
    if (!body || !review) return;
    setText("");
    setSendError(undefined);
    try {
      if (selectedThread) {
        await call("review.comment", { thread: selectedThread.id, text: body, author: "hank" });
      } else if (sel?.kind === "line" && sendMode === "draft") {
        const { id } = await call<{ id: number }>("review.draft", { pr: prKey, path: sel.path, side: sel.side, line: sel.line, start_line: sel.start, body, author: "hank" });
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
          { id: "review-split", title: "Toggle Split Diff", group: "Reviews", run: () => setMode((m) => (m === "split" ? "unified" : "split")) },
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
    <div className="review-pane" style={{ gridTemplateColumns: `1fr ${inspectorWidth}px` }}>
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
        <div className="diff-bar">
          {activeStep ? (
            <>
              <button className="tool-button" disabled={stepIndex <= 0} onClick={() => goToStep(stepIndex - 1)} title="Previous step (←)">
                ‹
              </button>
              <span className="diff-bar-step">
                <span className="stack-num">
                  Step {stepIndex + 1} of {steps.length}
                </span>
                {activeStep.title}
              </span>
              <button className="tool-button" disabled={stepIndex >= steps.length - 1} onClick={() => goToStep(stepIndex + 1)} title="Next step (→)">
                ›
              </button>
            </>
          ) : (
            <span className="diff-bar-step muted">
              {steps.length ? (
                <button className="link-button" onClick={() => goToStep(0)}>
                  Start the walkthrough ({steps.length} steps)
                </button>
              ) : (
                `${review?.files.length ?? 0} files`
              )}
            </span>
          )}
          <div className="segmented small">
            {(["unified", "split"] as const).map((m) => (
              <button key={m} className={mode === m ? "selected" : ""} onClick={() => setMode(m)}>
                {m === "unified" ? "Unified" : "Split"}
              </button>
            ))}
          </div>
        </div>
        <div className="diff-wrap">
          <div
            className={`review-diff diff-viewport mode-${mode}`}
            ref={host}
            tabIndex={0}
            onKeyDown={onDiffKey}
            style={{ "--split": `${split * 100}%` } as React.CSSProperties}
          />
          {mode === "split" && (
            <div
              className="split-handle"
              style={{ left: `${split * 100}%` }}
              role="separator"
              aria-orientation="vertical"
              title="Drag to resize; double-click to center"
              onDoubleClick={() => setSplit(0.5)}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                const el = e.currentTarget;
                const box = el.parentElement!.getBoundingClientRect();
                el.setPointerCapture(e.pointerId);
                document.body.classList.add("resizing");
                const move = (m: PointerEvent) => setSplit(Math.min(0.85, Math.max(0.15, (m.clientX - box.left) / box.width)));
                const up = () => {
                  el.removeEventListener("pointermove", move);
                  el.removeEventListener("pointerup", up);
                  el.removeEventListener("pointercancel", up);
                  document.body.classList.remove("resizing");
                };
                el.addEventListener("pointermove", move);
                el.addEventListener("pointerup", up);
                el.addEventListener("pointercancel", up);
              }}
            />
          )}
        </div>
        {!diff && <div className="review-loading">{pr?.synced_at ? "Loading diff…" : "Fetching from GitHub…"}</div>}
      </div>
      <aside className="inspector">
        <Splitter width={inspectorWidth} onChange={setInspectorWidth} initial={330} min={260} max={900} edge="left" />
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
          {(["walkthrough", "comments", "files", "about"] as const).map((t) => (
            <button key={t} className={tab === t ? "selected" : ""} onClick={() => setTab(t)}>
              {t === "walkthrough"
                ? `Walkthrough${steps.length ? ` ${steps.filter((s) => s.done).length}/${steps.length}` : ""}`
                : t === "comments"
                  ? `Comments${review ? ` ${review.gh_threads.length + review.threads.length}` : ""}`
                  : t[0]!.toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
        <div className="inspector-list">
          {review && tab === "walkthrough" && (
            <WalkthroughList
              review={review}
              doc={doc}
              active={stepIndex}
              onGo={(i) => goToStep(i)}
              onRef={jumpToRef}
              onOverview={onOverview}
              onPick={(id) => {
                setWalkId(id);
                setStepIndex(-1);
              }}
            />
          )}
          {review && tab === "comments" && <CommentList review={review} selected={sel?.kind === "thread" ? sel.ref : undefined} onGo={jumpToRef} />}
          {review && tab === "files" && (
            <div>
              {review.files.map((f) => (
                <div
                  key={f.path}
                  className="file-item"
                  onMouseDown={() => jumpToFile(f.path)}
                  onContextMenu={async (e) => {
                    const picked = await contextMenu(e, [
                      { id: "whole", label: "Show Whole File", enabled: expandable.has(f.path) },
                      { id: "copy", label: "Copy Path" },
                    ]);
                    if (picked === "whole") {
                      showWholeFile(f.path);
                      jumpToFile(f.path);
                    }
                    if (picked === "copy") navigator.clipboard.writeText(f.path);
                  }}
                >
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

function rowClass(i: number, s: { built?: Built; sel: Selection; activeStep?: WalkthroughStep; flashing: Set<string>; mode: Mode }): string {
  const b = s.built;
  if (!b) return "";
  const m = b.meta[i]!;
  if (m.gap) return "expander";
  if (m.thread) {
    let cls = "";
    if (s.sel?.kind === "thread" && sameRef(m.thread, s.sel.ref)) cls += " sel";
    if (s.flashing.has(`${m.thread.type}:${m.thread.id}`)) cls += " flash";
    return cls;
  }
  const inRange = (side: Side, path: string, lo: number, hi: number) => {
    if (path !== m.path) return false;
    const n = side === "LEFT" ? m.left : m.right;
    return n !== undefined && n >= lo && n <= hi;
  };
  const split = s.mode === "split";
  let cls = "";
  const sel = s.sel?.kind === "line" ? s.sel : undefined;
  if (sel && inRange(sel.side, sel.path, sel.start ?? sel.line, sel.line)) cls += split ? (sel.side === "LEFT" ? " sel-l" : " sel-r") : " sel";
  const st = s.activeStep;
  if (st?.path && st.side && inRange(st.side, st.path, st.start_line!, st.end_line!)) cls += split ? (st.side === "LEFT" ? " step-l" : " step-r") : " in-step";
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
        {thread.outdated && <span className="chip">Outdated</span>}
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

const where = (path: string | null, line: number | null, start?: number | null) =>
  path ? `${path.split("/").at(-1)}:${start && start !== line ? `${start}–` : ""}${line ?? "?"}` : "Whole PR";

function CommentItem({ ref_, selected, who, place, text, chips, onGo }: { ref_: ThreadRef; selected?: ThreadRef; who: string; place: string; text: string; chips: string[]; onGo: (r: ThreadRef) => void }) {
  return (
    <div className={sameRef(ref_, selected) ? "thread-item selected" : "thread-item"} onMouseDown={() => onGo(ref_)}>
      <div className="thread-item-head">
        <b>{who}</b> <span>{place}</span>
        {chips.map((c) => (
          <span key={c} className="chip">
            {c}
          </span>
        ))}
      </div>
      <div className="thread-item-text">{text}</div>
    </div>
  );
}

function ghItem(t: GhThreadRow, selected: ThreadRef | undefined, onGo: (r: ThreadRef) => void) {
  const last = t.comments.at(-1);
  const chips = [t.resolved ? "Resolved" : "Open", ...(t.outdated ? ["Outdated"] : []), ...(t.comments.length > 1 ? [`${t.comments.length - 1} replies, last ${last?.author}`] : [])];
  return (
    <CommentItem
      key={`gh:${t.id}`}
      ref_={{ type: "gh", id: t.id }}
      selected={selected}
      who={t.comments[0]?.author ?? ""}
      place={where(t.path, t.line)}
      text={t.comments[0]?.body ?? ""}
      chips={chips}
      onGo={onGo}
    />
  );
}

function localItem(t: ReviewThread, selected: ThreadRef | undefined, onGo: (r: ThreadRef) => void) {
  const last = t.messages.at(-1);
  const chips = [...(t.outdated ? ["Outdated"] : []), ...(t.resolved ? ["Resolved"] : last?.author === "hank" ? ["Waiting for Claude"] : [])];
  return (
    <CommentItem
      key={`local:${t.id}`}
      ref_={{ type: "local", id: String(t.id) }}
      selected={selected}
      who={last?.author === "claude" ? "Claude" : "You"}
      place={where(t.path, t.line, t.start_line)}
      text={last?.text ?? ""}
      chips={chips}
      onGo={onGo}
    />
  );
}

function draftItem(d: ReviewDraft, selected: ThreadRef | undefined, onGo: (r: ThreadRef) => void) {
  return (
    <CommentItem
      key={`draft:${d.id}`}
      ref_={{ type: "draft", id: String(d.id) }}
      selected={selected}
      who={d.author === "claude" ? "Claude (draft)" : "You (draft)"}
      place={where(d.path, d.line, d.start_line)}
      text={d.body}
      chips={d.outdated ? ["Outdated"] : []}
      onGo={onGo}
    />
  );
}

function WalkthroughList({
  review,
  doc,
  active,
  onGo,
  onRef,
  onPick,
  onOverview,
}: {
  review: Review;
  doc?: WalkthroughDoc;
  active: number;
  onGo: (i: number) => void;
  onRef: (r: ThreadRef) => void;
  onPick: (id: string) => void;
  onOverview: (id: string) => void;
}) {
  const [overviewOpen, setOverviewOpen] = useState(false);
  const activeRow = useRef<HTMLDivElement>(null);
  // The pane is rebuilt when a step opens another PR, so the list would otherwise start at the top.
  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [active, doc?.id]);
  if (!doc) {
    return (
      <div className="note-list-empty">
        No walkthrough covers this PR yet. Ask Claude for one; it writes it with <code>review.set_walkthrough</code>.
      </div>
    );
  }
  const here = review.pr.key;
  const prTitle = new Map(doc.prs.map((p) => [p.key, p]));
  return (
    <div>
      {review.walkthroughs.length > 1 && (
        <select className="walk-picker" value={doc.id} onChange={(e) => onPick(e.target.value)}>
          {review.walkthroughs.map((w) => (
            <option key={w.id} value={w.id}>
              {w.title}
            </option>
          ))}
        </select>
      )}
      <div className="walk-title">
        {doc.title}
        <button className="link-button" onClick={() => onOverview(doc.id)}>
          Overview
        </button>
      </div>
      {doc.overview && (
        <div className={active < 0 || overviewOpen ? "walk-overview md" : "walk-overview md collapsed"} onMouseDown={() => active >= 0 && setOverviewOpen(!overviewOpen)}>
          <Markdown source={doc.overview} />
        </div>
      )}
      {doc.steps.map((s, i) => {
        const onThisPr = s.pr === here;
        const found = s.path && onThisPr ? commentsIn(review, s) : undefined;
        const count = found ? found.gh.length + found.local.length + found.drafts.length : s.comments;
        const newPr = s.pr && s.pr !== doc.steps[i - 1]?.pr;
        const p = s.pr ? prTitle.get(s.pr) : undefined;
        return (
          <div key={s.id}>
            {newPr && p && (
              <>
                <div className={onThisPr ? "walk-pr here" : "walk-pr"} title={p.title} onMouseDown={() => !onThisPr && onGo(i)}>
                  <span className="mono">
                    {p.repo.split("/")[1]}#{p.number}
                  </span>{" "}
                  {p.title}
                </div>
                {onThisPr && p.note && (
                  <div className="walk-pr-note md">
                    <Markdown source={p.note} />
                  </div>
                )}
              </>
            )}
            <div ref={i === active ? activeRow : undefined} className={i === active ? "stop selected" : onThisPr || !s.pr ? "stop" : "stop elsewhere"} onMouseDown={() => i !== active && onGo(i)}>
              <div className="stop-head">
                <button
                  role="checkbox"
                  aria-checked={!!s.done}
                  className="check"
                  tabIndex={-1}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                  }}
                  onClick={() => call("review.check_step", { walkthrough: doc.id, id: s.id, done: !s.done })}
                />
                <span className="stop-num">{i + 1}</span>
                <span className="stop-title">{s.title}</span>
                {count > 0 && i !== active && <span className="badge muted">{count}</span>}
              </div>
              {s.stale ? <div className="stop-stale">A push changed this code; Claude needs to point the step again.</div> : null}
              {s.path && (
                <div className="stop-where">
                  {s.path.split("/").at(-1)}:{s.start_line}–{s.end_line}
                  {s.side === "LEFT" ? " (removed)" : ""} · {s.end_line! - s.start_line! + 1} lines
                </div>
              )}
              {i === active && (
                <div className="stop-body">
                  <div className="md">
                    <Markdown source={s.body} />
                  </div>
                  {found && count > 0 && (
                    <div className="step-comments">
                      <div className="stop-label">Comments on these lines</div>
                      {found.gh.map((t) => ghItem(t, undefined, onRef))}
                      {found.local.map((t) => localItem(t, undefined, onRef))}
                      {found.drafts.map((d) => draftItem(d, undefined, onRef))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
      <div className="composer-hint">← and → move between steps, across PRs · Return marks the step read · Space marks it and moves on</div>
    </div>
  );
}

function CommentList({ review, selected, onGo }: { review: Review; selected?: ThreadRef; onGo: (r: ThreadRef) => void }) {
  const [showResolved, setShowResolved] = useState(true);
  const gh = review.gh_threads.filter((t) => showResolved || !t.resolved);
  const local = review.threads.filter((t) => showResolved || !t.resolved);
  const openGh = review.gh_threads.filter((t) => !t.resolved).length;
  const section = (title: string, items: React.ReactNode[]) =>
    items.length ? (
      <div key={title}>
        <div className="note-list-heading">{title}</div>
        {items}
      </div>
    ) : null;
  // Open threads first, then by file and line, so the list reads like the diff.
  const order = <T extends { path: string | null; line: number | null; resolved: boolean | number }>(a: T, b: T) =>
    Number(a.resolved) - Number(b.resolved) || (a.path ?? "").localeCompare(b.path ?? "") || (a.line ?? 0) - (b.line ?? 0);
  return (
    <div>
      <div className="comment-summary">
        <span>
          GitHub: {openGh} open, {review.gh_threads.length - openGh} resolved
        </span>
        <label>
          <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Resolved
        </label>
      </div>
      {section(
        "On GitHub",
        [...gh].sort(order).map((t) => ghItem(t, selected, onGo)),
      )}
      {section(
        "With Claude",
        [...local].sort(order).map((t) => localItem(t, selected, onGo)),
      )}
      {section(
        "Drafts for GitHub",
        review.drafts.map((d) => draftItem(d, selected, onGo)),
      )}
      {!gh.length && !local.length && !review.drafts.length && <div className="note-list-empty">No comments yet.</div>}
    </div>
  );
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
