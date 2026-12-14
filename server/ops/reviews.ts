import type { Database } from "bun:sqlite";
import { z } from "zod";
import { escapeHtml, highlighterFor } from "../diff/highlight.ts";
import { lineAt, parsePatch, relocate, type Side } from "../diff/patch.ts";
import { type Row, RowKind } from "../diff/rows.ts";
import type { GhPr } from "../github.ts";
import { defineOp, OpError, type OpContext } from "./registry.ts";

export type PrRole = "author" | "reviewer" | "other";

export type PrSummary = {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  state: string;
  is_draft: number;
  base_ref: string;
  head_ref: string;
  head_sha: string;
  additions: number;
  deletions: number;
  changed_files: number;
  review_decision: string | null;
  checks: string | null;
  role: PrRole;
  gh_updated_at: string;
  synced_at: string | null;
  synced_sha: string | null;
  opened_at: string | null;
  open_questions: number;
  drafts: number;
  /** The PR this one is stacked on, when that PR is open here too. */
  parent: string | null;
};

export type PrFile = { path: string; old_path: string | null; status: string; additions: number; deletions: number; has_patch: boolean };

export type GhThreadRow = {
  id: string;
  path: string;
  side: Side;
  line: number | null;
  start_line: number | null;
  resolved: boolean;
  outdated: boolean;
  comments: { author: string; body: string; created_at: string; url: string }[];
};

export type ReviewMessage = { id: number; author: "hank" | "claude"; text: string; created_at: string };

export type ReviewThread = {
  id: number;
  path: string | null;
  side: Side | null;
  line: number | null;
  start_line: number | null;
  outdated: number;
  resolved: number;
  created_at: string;
  messages: ReviewMessage[];
};

export type ReviewDraft = {
  id: number;
  path: string;
  side: Side;
  line: number;
  start_line: number | null;
  body: string;
  author: "hank" | "claude";
  outdated: number;
  created_at: string;
};

export type ReviewStep = {
  id: string;
  title: string;
  body: string;
  path: string | null;
  side: Side | null;
  start_line: number | null;
  end_line: number | null;
  done: number;
};

export type Walkthrough = { overview: string; updated_at: string };

export type Review = {
  pr: PrSummary & { body: string };
  viewer: string;
  files: PrFile[];
  gh_threads: GhThreadRow[];
  threads: ReviewThread[];
  drafts: ReviewDraft[];
  walkthrough: Walkthrough | null;
  steps: ReviewStep[];
  /** Open PRs in the same stack, bottom first, including this one. */
  stack: { key: string; number: number; title: string }[];
};

export type ReviewDiff = {
  key: string;
  sha: string;
  files: { path: string; row: number }[];
  rows: Row[];
  /** Length of the longest line, so the UI can size horizontal scrolling without measuring. */
  max_cols: number;
};

const PrRef = z
  .string()
  .describe('A pull request as "owner/repo#123" or its GitHub URL.')
  .transform((s, c) => {
    const m = s.trim().match(/^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)/);
    if (!m) {
      c.addIssue({ code: "custom", message: 'expected "owner/repo#123" or a pull request URL' });
      return z.NEVER;
    }
    return `${m[1]}#${m[2]}`;
  });

const SideSchema = z.enum(["LEFT", "RIGHT"]).default("RIGHT").describe("RIGHT is the new file (added and unchanged lines), LEFT the old one (removed lines).");

const Notify = z.string().max(200).optional().describe("If set, Hank gets a desktop notification with this text that opens the review.");

const SEARCHES: [string, PrRole][] = [
  ["is:pr is:open archived:false author:@me", "author"],
  ["is:pr is:open archived:false review-requested:@me", "reviewer"],
  ["is:pr is:open archived:false reviewed-by:@me -author:@me", "reviewer"],
];

const now = () => new Date().toISOString();

function prKey(repo: string, number: number) {
  return `${repo}#${number}`;
}

const SUMMARY_SQL = `SELECT p.key, p.repo, p.number, p.title, p.url, p.author, p.state, p.is_draft, p.base_ref, p.head_ref, p.head_sha,
    p.additions, p.deletions, p.changed_files, p.review_decision, p.checks, p.role, p.gh_updated_at, p.synced_at, p.synced_sha, p.opened_at,
    (SELECT count(*) FROM review_threads t WHERE t.pr = p.key AND t.resolved = 0
       AND (SELECT author FROM review_messages m WHERE m.thread = t.id ORDER BY m.id DESC LIMIT 1) = 'hank') AS open_questions,
    (SELECT count(*) FROM review_drafts d WHERE d.pr = p.key AND d.submitted_at IS NULL) AS drafts,
    (SELECT b.key FROM prs b WHERE b.repo = p.repo AND b.head_ref = p.base_ref AND b.state = 'OPEN' ORDER BY b.number DESC LIMIT 1) AS parent
  FROM prs p`;

function summary(db: Database, key: string): PrSummary & { body: string } {
  const row = db.query<PrSummary & { body: string }, [string]>(`${SUMMARY_SQL.replace("p.opened_at,", "p.opened_at, p.body,")} WHERE p.key = ?`).get(key);
  if (!row) throw new OpError("not_found", `${key} is not synced; open it with review.open first`);
  return row;
}

function upsertPr(db: Database, pr: GhPr, role: PrRole | undefined, withBody: boolean) {
  const key = prKey(pr.repo, pr.number);
  db.run(
    `INSERT INTO prs (key, repo, number, title, body, url, author, state, is_draft, base_ref, head_ref, head_sha, additions, deletions,
       changed_files, review_decision, checks, role, gh_updated_at, listed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET title = excluded.title, body = CASE WHEN ? THEN excluded.body ELSE prs.body END, url = excluded.url,
       author = excluded.author, state = excluded.state, is_draft = excluded.is_draft, base_ref = excluded.base_ref, head_ref = excluded.head_ref,
       head_sha = excluded.head_sha, additions = excluded.additions, deletions = excluded.deletions, changed_files = excluded.changed_files,
       review_decision = excluded.review_decision, checks = excluded.checks, gh_updated_at = excluded.gh_updated_at,
       role = CASE WHEN ? IS NULL THEN prs.role ELSE excluded.role END, listed_at = excluded.listed_at`,
    [
      key, pr.repo, pr.number, pr.title, pr.body, pr.url, pr.author, pr.state, pr.is_draft ? 1 : 0, pr.base_ref, pr.head_ref, pr.head_sha,
      pr.additions, pr.deletions, pr.changed_files, pr.review_decision, pr.checks, role ?? "other", pr.gh_updated_at, now(),
      withBody ? 1 : 0, role ?? null,
    ],
  );
  return key;
}

type FileRow = { path: string; old_path: string | null; status: string; additions: number; deletions: number; patch: string | null };

function fileRows(db: Database, key: string): FileRow[] {
  return db.query<FileRow, [string]>("SELECT path, old_path, status, additions, deletions, patch FROM pr_files WHERE pr = ? ORDER BY position").all(key);
}

/** Follows each local thread and draft to where its line is in the new diff, or marks it outdated. */
function reanchor(db: Database, key: string, sha: string) {
  const hunks = new Map(fileRows(db, key).map((f) => [f.path, parsePatch(f.patch ?? "")]));
  for (const table of ["review_threads", "review_drafts"] as const) {
    const rows = db
      .query<{ id: number; path: string | null; side: Side; line: number; start_line: number | null; line_text: string | null }, [string, string]>(
        `SELECT id, path, side, line, start_line, line_text FROM ${table} WHERE pr = ? AND sha != ? AND outdated = 0 AND path IS NOT NULL`,
      )
      .all(key, sha);
    for (const r of rows) {
      const file = hunks.get(r.path!);
      const at = file && r.line_text !== null ? relocate(file, r.side, r.line, r.line_text) : undefined;
      if (at === undefined) db.run(`UPDATE ${table} SET outdated = 1 WHERE id = ?`, [r.id]);
      else {
        const start = r.start_line === null ? null : Math.max(1, r.start_line + at - r.line);
        db.run(`UPDATE ${table} SET line = ?, start_line = ?, sha = ? WHERE id = ?`, [at, start, sha, r.id]);
      }
    }
  }
}

/** Fetches a PR's description, files and GitHub threads, and moves local anchors onto the new head. */
async function syncDetail(ctx: OpContext, repo: string, number: number): Promise<string> {
  const [{ pr, threads }, files] = await Promise.all([ctx.github.pr(repo, number), ctx.github.files(repo, number)]);
  const viewer = await ctx.github.viewer();
  const key = prKey(repo, number);
  ctx.db.transaction(() => {
    const existing = ctx.db.query<{ role: PrRole }, [string]>("SELECT role FROM prs WHERE key = ?").get(key);
    upsertPr(ctx.db, pr, existing?.role ?? (pr.author === viewer ? "author" : "other"), true);
    ctx.db.run("DELETE FROM pr_files WHERE pr = ?", [key]);
    files.forEach((f, i) =>
      ctx.db.run("INSERT INTO pr_files (pr, position, path, old_path, status, additions, deletions, patch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
        key, i, f.path, f.old_path, f.status, f.additions, f.deletions, f.patch,
      ]),
    );
    ctx.db.run("DELETE FROM pr_gh_threads WHERE pr = ?", [key]);
    for (const t of threads) {
      ctx.db.run("INSERT INTO pr_gh_threads (pr, id, path, side, line, start_line, resolved, outdated, comments) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
        key, t.id, t.path, t.side, t.line, t.start_line, t.resolved ? 1 : 0, t.outdated ? 1 : 0, JSON.stringify(t.comments),
      ]);
    }
    reanchor(ctx.db, key, pr.head_sha);
    ctx.db.run("DELETE FROM pr_blobs WHERE repo = ? AND sha NOT IN (SELECT coalesce(synced_sha, '') FROM prs WHERE repo = ?) AND sha != ?", [repo, repo, pr.head_sha]);
    ctx.db.run("UPDATE prs SET synced_at = ?, synced_sha = ? WHERE key = ?", [now(), pr.head_sha, key]);
  })();
  diffCache.delete(key);
  ctx.emit("reviews", { pr: key, action: "sync" });
  return key;
}

type SyncState = { running?: Promise<unknown>; at?: string; error?: string };
const syncStates = new WeakMap<Database, SyncState>();
const syncState = (db: Database) => syncStates.get(db) ?? (syncStates.set(db, {}), syncStates.get(db)!);

async function syncList(ctx: OpContext) {
  const results = await Promise.all(SEARCHES.map(([q, role]) => ctx.github.search(q).then((prs) => prs.map((pr) => ({ pr, role })))));
  const seen = new Map<string, { pr: GhPr; role: PrRole }>();
  for (const { pr, role } of results.flat()) {
    const key = prKey(pr.repo, pr.number);
    if (!seen.has(key) || role === "author") seen.set(key, { pr, role });
  }
  const stale: [string, number][] = [];
  ctx.db.transaction(() => {
    const before = new Map(
      ctx.db.query<{ key: string; synced_sha: string | null; synced_at: string | null }, []>("SELECT key, synced_sha, synced_at FROM prs").all().map((r) => [r.key, r]),
    );
    for (const [key, { pr, role }] of seen) {
      upsertPr(ctx.db, pr, role, false);
      const b = before.get(key);
      // Only PRs Hank has opened keep their files and threads up to date.
      if (b?.synced_at && (b.synced_sha !== pr.head_sha || pr.gh_updated_at > b.synced_at)) stale.push([pr.repo, pr.number]);
    }
    // Merged or closed since the last sync; review.open fetches the real state if Hank goes back to one.
    for (const key of before.keys()) {
      if (!seen.has(key)) ctx.db.run("UPDATE prs SET state = 'CLOSED' WHERE key = ? AND state = 'OPEN' AND role != 'other'", [key]);
    }
  })();
  for (let i = 0; i < stale.length; i += 4) await Promise.all(stale.slice(i, i + 4).map(([r, n]) => syncDetail(ctx, r, n)));
  ctx.emit("reviews", { action: "sync" });
  return { prs: seen.size, refreshed: stale.length };
}

// Rendered diffs, by PR, for the sha they were rendered at.
const diffCache = new Map<string, ReviewDiff>();
const DIFF_CACHE_SIZE = 8;

function renderDiff(db: Database, key: string): ReviewDiff {
  const { synced_sha } = summary(db, key);
  const cached = diffCache.get(key);
  if (cached && cached.sha === synced_sha) return cached;
  const rows: Row[] = [];
  const files: ReviewDiff["files"] = [];
  let maxCols = 0;
  for (const f of fileRows(db, key)) {
    files.push({ path: f.path, row: rows.length });
    const label = f.old_path && f.old_path !== f.path ? `${f.old_path} → ${f.path}` : f.path;
    rows.push([RowKind.File, f.additions, f.deletions, escapeHtml(label)]);
    if (f.patch === null) {
      rows.push([RowKind.Hunk, 0, 0, f.status === "removed" ? "File deleted" : "Binary file, or too large for GitHub to show a diff"]);
      continue;
    }
    const highlight = highlighterFor(f.path);
    for (const h of parsePatch(f.patch)) {
      rows.push([RowKind.Hunk, 0, 0, escapeHtml(h.header)]);
      for (const l of h.lines) {
        const kind = l.kind === "add" ? RowKind.Add : l.kind === "del" ? RowKind.Del : RowKind.Context;
        rows.push([kind, l.old, l.new, highlight(l.text)]);
        maxCols = Math.max(maxCols, l.text.length + (l.text.match(/\t/g)?.length ?? 0) * 3);
      }
    }
  }
  const diff = { key, sha: synced_sha ?? "", files, rows, max_cols: maxCols };
  diffCache.delete(key);
  diffCache.set(key, diff);
  if (diffCache.size > DIFF_CACHE_SIZE) diffCache.delete(diffCache.keys().next().value!);
  return diff;
}

function stackOf(db: Database, pr: PrSummary) {
  type S = { key: string; number: number; title: string; base_ref: string; head_ref: string };
  const open = db.query<S, [string]>("SELECT key, number, title, base_ref, head_ref FROM prs WHERE repo = ? AND state = 'OPEN' ORDER BY number").all(pr.repo);
  const self = open.find((p) => p.key === pr.key) ?? { key: pr.key, number: pr.number, title: pr.title, base_ref: pr.base_ref, head_ref: pr.head_ref };
  const chain = [self];
  const seen = new Set([self.key]);
  for (let p = self; ; ) {
    const below = open.find((o) => o.head_ref === p.base_ref && !seen.has(o.key));
    if (!below) break;
    chain.unshift(below);
    seen.add(below.key);
    p = below;
  }
  for (let p = self; ; ) {
    const above = open.find((o) => o.base_ref === p.head_ref && !seen.has(o.key));
    if (!above) break;
    chain.push(above);
    seen.add(above.key);
    p = above;
  }
  return chain.length > 1 ? chain.map(({ key, number, title }) => ({ key, number, title })) : [];
}

function cachedBlob(db: Database, repo: string, sha: string, path: string): string[] | undefined {
  const row = db.query<{ text: string }, [string, string, string]>("SELECT text FROM pr_blobs WHERE repo = ? AND sha = ? AND path = ?").get(repo, sha, path);
  return row?.text.split("\n");
}

/**
 * The anchor's line must be in the diff, so it can be drawn and later posted to GitHub. Local
 * threads (`context`) may also sit on an unchanged line of the new file outside the hunks.
 */
function anchor(db: Database, key: string, path: string, side: Side, line: number, start_line: number | undefined, context = false) {
  const file = fileRows(db, key).find((f) => f.path === path);
  if (!file) throw new OpError("invalid_input", `${path} is not changed in ${key}`);
  const hunks = parsePatch(file.patch ?? "");
  let text = lineAt(hunks, side, line);
  if (text === undefined && context && side === "RIGHT") {
    const pr = summary(db, key);
    const lines = cachedBlob(db, pr.repo, pr.synced_sha ?? pr.head_sha, path) ?? [];
    if (line <= lines.length) {
      if (start_line !== undefined && start_line > line) throw new OpError("invalid_input", `start_line ${start_line} must be at or above line ${line}`);
      return lines[line - 1]!;
    }
  }
  if (text === undefined) {
    throw new OpError(
      "invalid_input",
      context
        ? `${side} line ${line} of ${path} is not in the diff or the shown context; pick a changed line, or leave out path for a comment on the whole PR`
        : `${side} line ${line} of ${path} is not in the diff, and GitHub only takes comments on lines in the diff`,
    );
  }
  if (start_line !== undefined && (start_line > line || lineAt(hunks, side, start_line) === undefined)) {
    throw new OpError("invalid_input", `start_line ${start_line} must be in the same diff, at or above line ${line}`);
  }
  return text;
}

function readReview(ctx: OpContext, key: string, viewer: string): Review {
  const { db } = ctx;
  const pr = summary(db, key);
  const files = fileRows(db, key).map(({ patch, ...f }) => ({ ...f, has_patch: patch !== null }));
  const gh_threads = db
    .query<Omit<GhThreadRow, "comments" | "resolved" | "outdated"> & { comments: string; resolved: number; outdated: number }, [string]>(
      "SELECT id, path, side, line, start_line, resolved, outdated, comments FROM pr_gh_threads WHERE pr = ?",
    )
    .all(key)
    .map((t) => ({ ...t, resolved: !!t.resolved, outdated: !!t.outdated, comments: JSON.parse(t.comments) }));
  const threadRows = db
    .query<Omit<ReviewThread, "messages">, [string]>("SELECT id, path, side, line, start_line, outdated, resolved, created_at FROM review_threads WHERE pr = ? ORDER BY id")
    .all(key);
  const messages = db
    .query<ReviewMessage & { thread: number }, [string]>(
      "SELECT m.id, m.thread, m.author, m.text, m.created_at FROM review_messages m JOIN review_threads t ON t.id = m.thread WHERE t.pr = ? ORDER BY m.id",
    )
    .all(key);
  const threads = threadRows.map((t) => ({ ...t, messages: messages.filter((m) => m.thread === t.id).map(({ thread: _, ...m }) => m) }));
  const drafts = db
    .query<ReviewDraft, [string]>(
      "SELECT id, path, side, line, start_line, body, author, outdated, created_at FROM review_drafts WHERE pr = ? AND submitted_at IS NULL ORDER BY id",
    )
    .all(key);
  const steps = db
    .query<ReviewStep, [string]>("SELECT id, title, body, path, side, start_line, end_line, done FROM review_steps WHERE pr = ? ORDER BY position")
    .all(key);
  const walkthrough = db.query<Walkthrough, [string]>("SELECT overview, updated_at FROM review_walkthroughs WHERE pr = ?").get(key);
  return { pr, viewer, files, gh_threads, threads, drafts, walkthrough, steps, stack: stackOf(db, pr) };
}

function threadPr(db: Database, thread: number) {
  const row = db.query<{ pr: string; path: string | null; line: number | null }, [number]>("SELECT pr, path, line FROM review_threads WHERE id = ?").get(thread);
  if (!row) throw new OpError("not_found", `thread ${thread} not found`);
  return row;
}

export const reviewSync = defineOp({
  name: "review.sync",
  description:
    "Refresh the list of open PRs from GitHub: Hank's own, ones waiting for his review, and ones he has reviewed. PRs he has opened in the reviewer also get their files and threads refreshed. Runs every few minutes by itself.",
  input: z.object({}),
  handler: async (ctx) => {
    const state = syncState(ctx.db);
    if (state.running) return await state.running;
    state.running = syncList(ctx)
      .then((r) => {
        state.error = undefined;
        return r;
      })
      .catch((err) => {
        state.error = String(err.message ?? err);
        throw new OpError("conflict", `GitHub sync failed: ${state.error}`);
      })
      .finally(() => {
        state.running = undefined;
        state.at = now();
        ctx.emit("reviews", { action: "sync" });
      });
    return await state.running;
  },
});

export const reviewList = defineOp({
  name: "review.list",
  description: "Open PRs in the reviewer: Hank's own and those he reviews, with unanswered questions and unsent draft comments, plus the last sync's time and error.",
  input: z.object({}),
  handler: ({ db }) => {
    const state = syncState(db);
    const prs = db
      .query<PrSummary, [string]>(`${SUMMARY_SQL} WHERE p.state = 'OPEN' OR p.opened_at > ? ORDER BY p.gh_updated_at DESC`)
      .all(new Date(Date.now() - 14 * 86_400_000).toISOString());
    return { prs, sync: { at: state.at ?? null, error: state.error ?? null, running: !!state.running } };
  },
});

export const reviewOpen = defineOp({
  name: "review.open",
  description:
    "Fetch a PR's files and GitHub threads into the reviewer (any PR, not only listed ones) and return its review: files, threads, drafts and walkthrough. Call this first when reviewing a PR with Hank. Pass refresh to fetch again even if nothing changed.",
  input: z.object({ pr: PrRef, refresh: z.boolean().default(false) }),
  handler: async (ctx, { pr, refresh }) => {
    const [repo, number] = pr.split("#") as [string, string];
    const existing = ctx.db.query<{ synced_at: string | null; synced_sha: string | null; head_sha: string }, [string]>(
      "SELECT synced_at, synced_sha, head_sha FROM prs WHERE key = ?",
    ).get(pr);
    if (refresh || !existing?.synced_at || existing.synced_sha !== existing.head_sha) await syncDetail(ctx, repo, Number(number));
    ctx.db.run("UPDATE prs SET opened_at = ? WHERE key = ?", [now(), pr]);
    return readReview(ctx, pr, await ctx.github.viewer());
  },
});

export const reviewGet = defineOp({
  name: "review.get",
  description: "Read a PR's review as it stands: files, GitHub threads, Hank and Claude's threads, unsent drafts, walkthrough and stack.",
  input: z.object({ pr: PrRef }),
  handler: async (ctx, { pr }) => readReview(ctx, pr, await ctx.github.viewer()),
});

export const reviewDiff = defineOp({
  name: "review.diff",
  description: "The PR's diff as rendered rows for the UI. Claude should read code from a local checkout instead.",
  input: z.object({ pr: PrRef }),
  handler: ({ db }, { pr }) => renderDiff(db, pr),
});

export const reviewContext = defineOp({
  name: "review.context",
  description: "Lines of a changed file as it is at the PR's head, highlighted, for showing unchanged code around the hunks.",
  input: z.object({ pr: PrRef, path: z.string(), from: z.number().int().positive(), to: z.number().int().positive() }),
  handler: async (ctx, { pr, path, from, to }) => {
    const row = summary(ctx.db, pr);
    const file = fileRows(ctx.db, pr).find((f) => f.path === path);
    if (!file || file.status === "removed") throw new OpError("not_found", `${path} has no new version in ${pr}`);
    const sha = row.synced_sha ?? row.head_sha;
    let lines = cachedBlob(ctx.db, row.repo, sha, path);
    if (!lines) {
      const text = await ctx.github.contents(row.repo, sha, path).catch((err) => {
        throw new OpError("conflict", `could not fetch ${path} from GitHub: ${err.message ?? err}`);
      });
      ctx.db.run("INSERT OR REPLACE INTO pr_blobs (repo, sha, path, text) VALUES (?, ?, ?, ?)", [row.repo, sha, path, text]);
      lines = text.split("\n");
    }
    // A file ending in a newline splits into a last empty string that is not a line.
    const total = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    const start = Math.min(from, total + 1);
    const end = Math.min(to, total, start + 4999);
    const highlight = highlighterFor(path);
    return { path, total, from: start, lines: lines.slice(start - 1, end).map(highlight) };
  },
});

export const reviewSetWalkthrough = defineOp({
  name: "review.set_walkthrough",
  description:
    "Write the guided walkthrough of a PR that Hank reads in the reviewer: a markdown overview (what the PR does and why, how to read it), then steps in reading order. A step about code names a changed file and a line range (new-file lines, or `side: LEFT` for removed code); Hank sees the range highlighted with the code around it, plus every comment on those lines. Steps without a path are prose. Replaces the previous walkthrough; steps that keep their id keep Hank's done tick.",
  input: z.object({
    pr: PrRef,
    overview: z.string().max(40_000).default(""),
    steps: z
      .array(
        z.object({
          id: z.string().regex(/^[\w.-]{1,64}$/),
          title: z.string().min(1).max(200),
          body: z.string().max(20_000).describe("Markdown: why this code matters, what it does, what to look for."),
          path: z.string().optional(),
          side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
          start_line: z.number().int().positive().optional(),
          end_line: z.number().int().positive().optional(),
        }),
      )
      .max(80),
    notify: Notify,
  }),
  handler: (ctx, { pr, overview, steps, notify }) => {
    const { title } = summary(ctx.db, pr);
    const files = new Map(fileRows(ctx.db, pr).map((f) => [f.path, f]));
    const ids = new Set<string>();
    for (const s of steps) {
      if (ids.has(s.id)) throw new OpError("invalid_input", `duplicate step id ${s.id}`);
      ids.add(s.id);
      if (s.path === undefined) continue;
      const file = files.get(s.path);
      if (!file) throw new OpError("invalid_input", `step ${s.id}: ${s.path} is not changed in ${pr}; steps can point only at changed files`);
      if (s.side === "LEFT" && file.status === "added") throw new OpError("invalid_input", `step ${s.id}: ${s.path} is new, so it has no LEFT side`);
      if (s.side === "RIGHT" && file.status === "removed") throw new OpError("invalid_input", `step ${s.id}: ${s.path} is deleted, so use side LEFT`);
      if (s.start_line === undefined || s.end_line === undefined || s.end_line < s.start_line) {
        throw new OpError("invalid_input", `step ${s.id}: a step on a file needs start_line <= end_line`);
      }
    }
    ctx.db.transaction(() => {
      const done = new Set(ctx.db.query<{ id: string }, [string]>("SELECT id FROM review_steps WHERE pr = ? AND done = 1").all(pr).map((r) => r.id));
      ctx.db.run("DELETE FROM review_steps WHERE pr = ?", [pr]);
      steps.forEach((s, i) =>
        ctx.db.run("INSERT INTO review_steps (pr, id, position, title, body, path, side, start_line, end_line, done) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
          pr, s.id, i, s.title, s.body, s.path ?? null, s.path ? s.side : null, s.start_line ?? null, s.end_line ?? null, done.has(s.id) ? 1 : 0,
        ]),
      );
      ctx.db.run(
        "INSERT INTO review_walkthroughs (pr, overview, updated_at) VALUES (?, ?, ?) ON CONFLICT (pr) DO UPDATE SET overview = excluded.overview, updated_at = excluded.updated_at",
        [pr, overview, now()],
      );
    })();
    ctx.emit("reviews", { pr, action: "walkthrough" });
    if (notify) ctx.emit("notify", { title, body: notify, route: `reviews?pr=${encodeURIComponent(pr)}` });
    return { pr, steps: steps.length };
  },
});

export const reviewCheckStep = defineOp({
  name: "review.check_step",
  description: "Mark a walkthrough step as read or unread.",
  input: z.object({ pr: PrRef, id: z.string(), done: z.boolean() }),
  handler: (ctx, { pr, id, done }) => {
    const { changes } = ctx.db.run("UPDATE review_steps SET done = ? WHERE pr = ? AND id = ?", [done ? 1 : 0, pr, id]);
    if (!changes) throw new OpError("not_found", `step ${id} not found in ${pr}`);
    ctx.emit("reviews", { pr, action: "step" });
    return { pr, id, done };
  },
});

export const reviewComment = defineOp({
  name: "review.comment",
  description:
    "Add to a local thread between Hank and Claude: reply with `thread`, or start one on a diff line (`path`, `line`, optional `side` and `start_line` for a range) or on the whole PR (no path). These stay local; use review.draft for comments meant for GitHub. Hank's messages are questions for Claude, also broadcast on the `questions` topic (`hq events --topic questions` under Monitor) and listed by review.questions.",
  input: z.object({
    pr: PrRef.optional().describe("Required when starting a thread."),
    thread: z.number().int().optional(),
    path: z.string().optional(),
    side: SideSchema,
    line: z.number().int().positive().optional(),
    start_line: z.number().int().positive().optional(),
    text: z.string().trim().min(1).max(20_000),
    author: z.enum(["hank", "claude"]).default("claude"),
  }),
  handler: (ctx, input) => {
    const { db } = ctx;
    let thread = input.thread;
    const created = now();
    db.transaction(() => {
      if (thread === undefined) {
        if (!input.pr) throw new OpError("invalid_input", "pass thread to reply, or pr to start a thread");
        const pr = summary(db, input.pr);
        let lineText: string | null = null;
        if (input.path !== undefined) {
          if (input.line === undefined) throw new OpError("invalid_input", "a thread on a file needs a line");
          lineText = anchor(db, pr.key, input.path, input.side, input.line, input.start_line, true);
        }
        const res = db.run(
          "INSERT INTO review_threads (pr, path, side, line, start_line, line_text, sha, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [pr.key, input.path ?? null, input.path ? input.side : null, input.line ?? null, input.start_line ?? null, lineText, pr.synced_sha ?? pr.head_sha, created],
        );
        thread = Number(res.lastInsertRowid);
      } else threadPr(db, thread);
      db.run("INSERT INTO review_messages (thread, author, text, created_at) VALUES (?, ?, ?, ?)", [thread!, input.author, input.text, created]);
      // A new message reopens a resolved thread.
      db.run("UPDATE review_threads SET resolved = 0 WHERE id = ?", [thread!]);
    })();
    const { pr, path, line } = threadPr(db, thread!);
    const { title } = summary(db, pr);
    ctx.emit("reviews", { pr, action: "comment", thread, author: input.author });
    if (input.author === "hank") ctx.emit("questions", { kind: "review", pr, title, thread, path, line, text: input.text });
    else ctx.emit("notify", { title, body: `Claude answered: ${input.text.slice(0, 140)}`, route: `reviews?pr=${encodeURIComponent(pr)}&thread=${thread}` });
    return { thread };
  },
});

export const reviewResolve = defineOp({
  name: "review.resolve",
  description: "Resolve or reopen a local thread.",
  input: z.object({ thread: z.number().int(), resolved: z.boolean().default(true) }),
  handler: (ctx, { thread, resolved }) => {
    const { pr } = threadPr(ctx.db, thread);
    ctx.db.run("UPDATE review_threads SET resolved = ? WHERE id = ?", [resolved ? 1 : 0, thread]);
    ctx.emit("reviews", { pr, action: "resolve", thread });
    return { thread, resolved };
  },
});

export const reviewQuestions = defineOp({
  name: "review.questions",
  description: "Review threads where Hank asked something and Claude has not replied, across every PR, oldest first, with the line they are about.",
  input: z.object({}),
  handler: ({ db }) => {
    const threads = db
      .query<{ thread: number; pr: string; path: string | null; side: Side | null; line: number | null; start_line: number | null; line_text: string | null; text: string; created_at: string }, []>(
        `SELECT t.id AS thread, t.pr, t.path, t.side, t.line, t.start_line, t.line_text, m.text, m.created_at
         FROM review_threads t JOIN review_messages m ON m.id = (SELECT max(id) FROM review_messages WHERE thread = t.id)
         WHERE t.resolved = 0 AND m.author = 'hank' ORDER BY m.id`,
      )
      .all();
    return threads;
  },
});

export const reviewDraft = defineOp({
  name: "review.draft",
  description:
    "Write a comment for GitHub on a diff line. It stays a local draft that Hank can edit or delete; nothing reaches GitHub until he submits the review himself.",
  input: z.object({
    pr: PrRef,
    path: z.string(),
    side: SideSchema,
    line: z.number().int().positive(),
    start_line: z.number().int().positive().optional(),
    body: z.string().trim().min(1).max(60_000),
    author: z.enum(["hank", "claude"]).default("claude"),
  }),
  handler: (ctx, input) => {
    const pr = summary(ctx.db, input.pr);
    const lineText = anchor(ctx.db, pr.key, input.path, input.side, input.line, input.start_line);
    const res = ctx.db.run(
      "INSERT INTO review_drafts (pr, path, side, line, start_line, line_text, sha, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [pr.key, input.path, input.side, input.line, input.start_line ?? null, lineText, pr.synced_sha ?? pr.head_sha, input.body, input.author, now()],
    );
    ctx.emit("reviews", { pr: pr.key, action: "draft" });
    return { id: Number(res.lastInsertRowid) };
  },
});

function draftPr(db: Database, id: number) {
  const row = db.query<{ pr: string }, [number]>("SELECT pr FROM review_drafts WHERE id = ? AND submitted_at IS NULL").get(id);
  if (!row) throw new OpError("not_found", `draft ${id} not found`);
  return row.pr;
}

export const reviewEditDraft = defineOp({
  name: "review.edit_draft",
  description: "Change the text of an unsent draft comment.",
  input: z.object({ id: z.number().int(), body: z.string().trim().min(1).max(60_000) }),
  handler: (ctx, { id, body }) => {
    const pr = draftPr(ctx.db, id);
    ctx.db.run("UPDATE review_drafts SET body = ? WHERE id = ?", [body, id]);
    ctx.emit("reviews", { pr, action: "draft" });
    return { id };
  },
});

export const reviewDeleteDraft = defineOp({
  name: "review.delete_draft",
  description: "Delete an unsent draft comment.",
  input: z.object({ id: z.number().int() }),
  handler: (ctx, { id }) => {
    const pr = draftPr(ctx.db, id);
    ctx.db.run("DELETE FROM review_drafts WHERE id = ?", [id]);
    ctx.emit("reviews", { pr, action: "draft" });
    return { deleted: id };
  },
});

export const reviewSubmit = defineOp({
  name: "review.submit",
  description: "Post a review to GitHub with every current draft comment. Hank does this from the UI.",
  mcp: false,
  input: z.object({ pr: PrRef, event: z.enum(["COMMENT", "APPROVE", "REQUEST_CHANGES"]), body: z.string().max(60_000).default("") }),
  handler: async (ctx, { pr, event, body }) => {
    const summaryRow = summary(ctx.db, pr);
    const drafts = ctx.db
      .query<ReviewDraft, [string]>("SELECT * FROM review_drafts WHERE pr = ? AND submitted_at IS NULL AND outdated = 0 ORDER BY id")
      .all(pr);
    if (event === "COMMENT" && !body.trim() && drafts.length === 0) throw new OpError("invalid_input", "nothing to submit: add a summary or a draft comment");
    if (event === "APPROVE" && summaryRow.author === (await ctx.github.viewer())) throw new OpError("invalid_input", "GitHub does not let you approve your own PR");
    const sha = summaryRow.synced_sha ?? summaryRow.head_sha;
    const result = await ctx.github
      .submitReview(summaryRow.repo, summaryRow.number, {
        commit_id: sha,
        event,
        body,
        comments: drafts.map((d) => ({
          path: d.path,
          line: d.line,
          side: d.side,
          ...(d.start_line !== null && d.start_line !== d.line ? { start_line: d.start_line, start_side: d.side } : {}),
          body: d.body,
        })),
      })
      .catch((err) => {
        throw new OpError("conflict", `GitHub refused the review: ${err.message ?? err}`);
      });
    const submitted = now();
    for (const d of drafts) ctx.db.run("UPDATE review_drafts SET submitted_at = ? WHERE id = ?", [submitted, d.id]);
    await syncDetail(ctx, summaryRow.repo, summaryRow.number).catch(() => undefined);
    return { url: result.url, comments: drafts.length };
  },
});

export const reviewOps = [
  reviewSync,
  reviewList,
  reviewOpen,
  reviewGet,
  reviewDiff,
  reviewContext,
  reviewSetWalkthrough,
  reviewCheckStep,
  reviewComment,
  reviewResolve,
  reviewQuestions,
  reviewDraft,
  reviewEditDraft,
  reviewDeleteDraft,
  reviewSubmit,
];

