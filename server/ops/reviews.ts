import type { Database } from "bun:sqlite";
import { z } from "zod";
import { classifyFile, type FileKind } from "../diff/classify.ts";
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

export type Review = {
  pr: PrSummary & { body: string };
  viewer: string;
  files: PrFile[];
  gh_threads: GhThreadRow[];
  threads: ReviewThread[];
  drafts: ReviewDraft[];
  /** Walkthroughs that cover this PR, each with all its steps, on any PR. */
  walkthroughs: WalkthroughDoc[];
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
  await reanchorSteps(ctx, key, pr.head_sha);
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
  const walkthroughs = listWalkthroughs(db, key).map((w) => readWalkthrough(db, w.id));
  return { pr, viewer, files, gh_threads, threads, drafts, walkthroughs, stack: stackOf(db, pr) };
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
    return { prs, walkthroughs: listWalkthroughs(db), sync: { at: state.at ?? null, error: state.error ?? null, running: !!state.running } };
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
    const lines = await headBlob(ctx, row.repo, sha, path);
    // A file ending in a newline splits into a last empty string that is not a line.
    const total = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    const start = Math.min(from, total + 1);
    const end = Math.min(to, total, start + 4999);
    const highlight = highlighterFor(path);
    return { path, total, from: start, lines: lines.slice(start - 1, end).map(highlight) };
  },
});

const StepTarget = {
  path: z.string().optional().describe("A changed file of the step's PR. Leave out for a prose step."),
  side: z.enum(["LEFT", "RIGHT"]).optional().describe("RIGHT (default) is the new file; LEFT is removed code."),
  start_line: z.number().int().positive().optional().describe("First line. With `match`, only picks the occurrence nearest it."),
  end_line: z.number().int().positive().optional(),
  match: z.string().min(1).optional().describe("Text on the range's first line, e.g. `def overlap_problems(`. Preferred over line numbers."),
  end_match: z.string().min(1).optional().describe("Text on the range's last line, searched from the first line down."),
  lines: z.number().int().positive().max(2000).optional().describe("Length of the range, instead of end_line or end_match."),
};
const StepId = z.string().regex(/^[\w.-]{1,64}$/);
// One-PR walkthroughs are named by their PR's key, so ids allow "owner/repo#123".
const WalkthroughId = z.string().regex(/^[\w.#/-]{1,100}$/).describe('A short slug naming the walkthrough, e.g. "scorecard-1.8".');
const StepInput = z.object({
  id: StepId,
  pr: PrRef.optional().describe("The PR the step is on. Defaults to the walkthrough's only PR; leave out on a prose step about the whole walkthrough."),
  title: z.string().min(1).max(200),
  body: z.string().max(20_000).describe("Markdown: why this code matters, what it does, what to look for."),
  ...StepTarget,
});
type StepInput = z.infer<typeof StepInput>;
type Target = Pick<StepInput, keyof typeof StepTarget>;

/** A file's lines on one side: the whole new file at the head, or only the old lines the patch shows. */
type SideLines = { lines: Map<number, string>; total: number; changed: Set<number> };

async function headBlob(ctx: OpContext, repo: string, sha: string, path: string): Promise<string[]> {
  const cached = cachedBlob(ctx.db, repo, sha, path);
  if (cached) return cached;
  const text = await ctx.github.contents(repo, sha, path).catch((err) => {
    throw new OpError("conflict", `could not fetch ${path} from GitHub: ${err.message ?? err}`);
  });
  ctx.db.run("INSERT OR REPLACE INTO pr_blobs (repo, sha, path, text) VALUES (?, ?, ?, ?)", [repo, sha, path, text]);
  return text.split("\n");
}

async function sideLines(ctx: OpContext, pr: string, file: FileRow, side: Side, sha: string): Promise<SideLines> {
  const hunks = parsePatch(file.patch ?? "");
  const changed = new Set(hunks.flatMap((h) => h.lines.filter((l) => l.kind === (side === "RIGHT" ? "add" : "del")).map((l) => (side === "RIGHT" ? l.new : l.old))));
  if (side === "LEFT") {
    const lines = new Map<number, string>();
    for (const h of hunks) for (const l of h.lines) if (l.kind !== "add") lines.set(l.old, l.text);
    return { lines, total: Math.max(0, ...lines.keys()), changed };
  }
  const blob = await headBlob(ctx, summary(ctx.db, pr).repo, sha, file.path);
  const total = blob.at(-1) === "" ? blob.length - 1 : blob.length;
  return { lines: new Map(blob.slice(0, total).map((t, i) => [i + 1, t])), total, changed };
}

/** Turns a step's target into a line range, or explains exactly why it can't. */
function resolveRange(id: string, file: SideLines, t: Target): { start: number; end: number } {
  const fail = (msg: string): never => {
    throw new OpError("invalid_input", `step ${id}: ${msg}`);
  };
  let start = t.start_line;
  if (t.match !== undefined) {
    const hits = [...file.lines].filter(([, text]) => text.includes(t.match!)).map(([n]) => n);
    if (!hits.length) fail(`no line of ${t.path} contains ${JSON.stringify(t.match)}`);
    if (hits.length > 1 && t.start_line === undefined) fail(`${JSON.stringify(t.match)} is on lines ${hits.slice(0, 12).join(", ")} of ${t.path}; add start_line near the one you mean, or match more text`);
    start = hits.reduce((a, b) => (Math.abs(b - (t.start_line ?? b)) < Math.abs(a - (t.start_line ?? a)) ? b : a));
  }
  if (start === undefined) return fail("give match or start_line");
  let end = t.end_line;
  if (t.end_match !== undefined) {
    end = [...file.lines.keys()].sort((a, b) => a - b).find((n) => n >= start && file.lines.get(n)!.includes(t.end_match!));
    if (end === undefined) fail(`no line at or below ${start} of ${t.path} contains ${JSON.stringify(t.end_match)}`);
  } else if (t.lines !== undefined) end = start + t.lines - 1;
  if (end === undefined) return fail("give end_line, end_match or lines");
  if (end < start) fail(`the range ends (${end}) before it starts (${start})`);
  if (!file.lines.has(start) || !file.lines.has(end)) {
    fail(t.side === "LEFT" ? `LEFT lines ${start}-${end} are not all in the diff; removed code can only be shown where the patch has it` : `${t.path} has ${file.total} lines, so ${start}-${end} is out of range`);
  }
  return { start, end };
}

const textOf = (file: SideLines, start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => file.lines.get(start + i) ?? "").join("\n");

/** Where a range of code sits in a newer version of its file: the same block, else its first or last line, nearest where it was. */
function findAgain(file: SideLines, text: string, oldStart: number): { start: number; end: number } | undefined {
  const block = text.split("\n");
  const nearest = (cands: number[]) => (cands.length ? cands.reduce((a, b) => (Math.abs(b - oldStart) < Math.abs(a - oldStart) ? b : a)) : undefined);
  const exact = nearest([...file.lines.keys()].filter((n) => block.every((l, i) => file.lines.get(n + i) === l)));
  if (exact !== undefined) return { start: exact, end: exact + block.length - 1 };
  const first = block[0]!.trim();
  const byFirst = first ? nearest([...file.lines].filter(([, t]) => t.trim() === first).map(([n]) => n)) : undefined;
  if (byFirst !== undefined) return { start: byFirst, end: Math.min(file.total, byFirst + block.length - 1) };
  const last = block.at(-1)!.trim();
  const byLast = last ? nearest([...file.lines].filter(([, t]) => t.trim() === last).map(([n]) => n - block.length + 1)) : undefined;
  if (byLast !== undefined && byLast >= 1) return { start: byLast, end: byLast + block.length - 1 };
  return undefined;
}

type StepRow = WalkthroughStep & { anchor_text: string | null; sha: string | null };

export type StepReport = {
  id: string;
  pr: string | null;
  title: string;
  where: string | null;
  first: string | null;
  last: string | null;
  changed_lines: number;
  comments: number;
  stale: boolean;
  warnings: string[];
};

function commentCount(db: Database, pr: string, path: string, side: Side, lo: number, hi: number) {
  const inRange = (table: string, extra = "") =>
    db.query<{ n: number }, [string, string, string, number, number]>(`SELECT count(*) AS n FROM ${table} WHERE pr = ? AND path = ? AND side = ? AND line BETWEEN ? AND ? AND outdated = 0${extra}`).get(pr, path, side, lo, hi)!.n;
  return inRange("pr_gh_threads") + inRange("review_threads") + inRange("review_drafts", " AND submitted_at IS NULL");
}

/** What Claude needs to check a step landed where it meant: the first and last lines of code, and anything odd. */
function reportStep(db: Database, s: Omit<WalkthroughStep, "comments" | "done">, file?: SideLines): StepReport {
  const base = { id: s.id, pr: s.pr, title: s.title, stale: !!s.stale };
  if (!s.pr || !s.path || !s.side || !s.start_line || !s.end_line) return { ...base, where: null, first: null, last: null, changed_lines: 0, comments: 0, warnings: [] };
  const { start_line: lo, end_line: hi, path, side } = s;
  const clip = (t: string | undefined) => (t === undefined ? null : t.length > 140 ? `${t.slice(0, 140)}…` : t);
  let changed = 0;
  for (let n = lo; n <= hi; n++) if (file?.changed.has(n)) changed++;
  const warnings: string[] = [];
  if (s.stale) warnings.push("a push changed this code and the step's lines could not be found again; set the step again");
  if (file && changed === 0) warnings.push("no changed lines in this range; check it is the code you meant");
  if (hi - lo + 1 > 200) warnings.push(`${hi - lo + 1} lines is a lot to read in one step; consider splitting it`);
  return { ...base, where: `${path}:${lo}-${hi}${side === "LEFT" ? " (removed)" : ""}`, first: clip(file?.lines.get(lo)), last: clip(file?.lines.get(hi)), changed_lines: changed, comments: commentCount(db, s.pr, path, side, lo, hi), warnings };
}

const headOf = (db: Database, pr: string) => {
  const row = summary(db, pr);
  return row.synced_sha ?? row.head_sha;
};

/** Fetches any of these PRs whose files the reviewer doesn't have at their current head. */
async function ensureSynced(ctx: OpContext, prs: string[]) {
  const need: string[] = [];
  for (const pr of new Set(prs)) {
    const row = ctx.db.query<{ synced_sha: string | null; head_sha: string }, [string]>("SELECT synced_sha, head_sha FROM prs WHERE key = ?").get(pr);
    if (!row || row.synced_sha !== row.head_sha) need.push(pr);
  }
  for (let i = 0; i < need.length; i += 6) {
    await Promise.all(need.slice(i, i + 6).map((pr) => syncDetail(ctx, pr.split("#")[0]!, Number(pr.split("#")[1]))));
  }
}

type Resolved = { input: StepInput; pr: string | null; start: number | null; end: number | null; side: Side | null; anchor: string | null; sha: string | null; file?: SideLines };

async function resolveSteps(ctx: OpContext, prs: string[], steps: StepInput[]): Promise<Resolved[]> {
  const files = new Map<string, Map<string, FileRow>>();
  const filesOf = (pr: string) => files.get(pr) ?? files.set(pr, new Map(fileRows(ctx.db, pr).map((f) => [f.path, f]))).get(pr)!;
  const loaded = new Map<string, Promise<SideLines>>();
  return Promise.all(
    steps.map(async (s): Promise<Resolved> => {
      const pr = s.pr ?? (prs.length === 1 ? prs[0]! : null);
      if (pr && !prs.includes(pr)) throw new OpError("invalid_input", `step ${s.id}: ${pr} is not one of the walkthrough's PRs`);
      if (s.path === undefined) {
        if (s.match ?? s.start_line ?? s.end_line ?? s.end_match ?? s.lines) throw new OpError("invalid_input", `step ${s.id}: a line range needs a path`);
        return { input: s, pr, start: null, end: null, side: null, anchor: null, sha: null };
      }
      if (!pr) throw new OpError("invalid_input", `step ${s.id}: say which PR ${s.path} is in`);
      const side = s.side ?? "RIGHT";
      const file = filesOf(pr).get(s.path);
      if (!file) throw new OpError("invalid_input", `step ${s.id}: ${s.path} is not changed in ${pr}; steps can point only at changed files`);
      if (side === "LEFT" && file.status === "added") throw new OpError("invalid_input", `step ${s.id}: ${s.path} is new, so it has no LEFT side`);
      if (side === "RIGHT" && file.status === "removed") throw new OpError("invalid_input", `step ${s.id}: ${s.path} is deleted, so use side LEFT`);
      const sha = headOf(ctx.db, pr);
      const k = `${pr}:${side}:${s.path}`;
      if (!loaded.has(k)) loaded.set(k, sideLines(ctx, pr, file, side, sha));
      const lines = await loaded.get(k)!;
      const { start, end } = resolveRange(s.id, lines, { ...s, side });
      return { input: s, pr, start, end, side, anchor: textOf(lines, start, end), sha, file: lines };
    }),
  );
}

const asStep = (r: Resolved, stale = 0) => ({
  id: r.input.id,
  pr: r.pr,
  title: r.input.title,
  body: r.input.body,
  path: r.input.path ?? null,
  side: r.side,
  start_line: r.start,
  end_line: r.end,
  stale,
});

function writeStep(db: Database, walkthrough: string, r: Resolved, position: number, done: boolean) {
  db.run(
    "INSERT OR REPLACE INTO walkthrough_steps (walkthrough, id, position, pr, title, body, path, side, start_line, end_line, done, anchor_text, sha, stale) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
    [walkthrough, r.input.id, position, r.pr, r.input.title, r.input.body, r.input.path ?? null, r.side, r.start, r.end, done ? 1 : 0, r.anchor, r.sha],
  );
}

const STEP_COLUMNS = "id, pr, title, body, path, side, start_line, end_line, done, stale";
const stepRows = (db: Database, walkthrough: string) =>
  db.query<StepRow, [string]>(`SELECT ${STEP_COLUMNS}, anchor_text, sha, 0 AS comments FROM walkthrough_steps WHERE walkthrough = ? ORDER BY position`).all(walkthrough);

function walkthroughExists(db: Database, id: string) {
  const row = db.query<{ title: string }, [string]>("SELECT title FROM walkthroughs WHERE id = ?").get(id);
  if (!row) throw new OpError("not_found", `no walkthrough ${id}; review.walkthroughs lists them`);
  return row;
}

/** Moves every step on this PR onto its new head by finding its code again; steps whose code is gone are marked stale. */
async function reanchorSteps(ctx: OpContext, pr: string, sha: string) {
  const files = new Map(fileRows(ctx.db, pr).map((f) => [f.path, f]));
  const rows = ctx.db
    .query<StepRow & { walkthrough: string }, [string, string]>(
      `SELECT walkthrough, ${STEP_COLUMNS}, anchor_text, sha FROM walkthrough_steps WHERE pr = ? AND path IS NOT NULL AND stale = 0 AND anchor_text IS NOT NULL AND coalesce(sha, '') != ?`,
    )
    .all(pr, sha);
  const moves: { w: string; id: string; start: number; end: number; text: string }[] = [];
  const lost: { w: string; id: string }[] = [];
  for (const s of rows) {
    const file = files.get(s.path!);
    const lines = file && !(s.side === "RIGHT" && file.status === "removed") ? await sideLines(ctx, pr, file, s.side!, sha).catch(() => undefined) : undefined;
    const at = lines && findAgain(lines, s.anchor_text!, s.start_line!);
    if (at && lines) moves.push({ w: s.walkthrough, id: s.id, ...at, text: textOf(lines, at.start, at.end) });
    else lost.push({ w: s.walkthrough, id: s.id });
  }
  ctx.db.transaction(() => {
    for (const m of moves) ctx.db.run("UPDATE walkthrough_steps SET start_line = ?, end_line = ?, anchor_text = ?, sha = ? WHERE walkthrough = ? AND id = ?", [m.start, m.end, m.text, sha, m.w, m.id]);
    for (const l of lost) ctx.db.run("UPDATE walkthrough_steps SET stale = 1, sha = ? WHERE walkthrough = ? AND id = ?", [sha, l.w, l.id]);
  })();
  for (const w of new Set([...moves, ...lost].map((x) => x.w))) ctx.emit("reviews", { walkthrough: w, action: "walkthrough" });
}

export type WalkthroughStep = {
  id: string;
  /** null for a prose step about the whole walkthrough. */
  pr: string | null;
  title: string;
  body: string;
  path: string | null;
  side: Side | null;
  start_line: number | null;
  end_line: number | null;
  done: number;
  /** 1 when a push changed the code so much the step's lines could not be found again. */
  stale: number;
  /** Open comments of any kind on the step's lines. */
  comments: number;
};

/** Lines added and removed, in total and by kind of file. */
export type LineStats = { additions: number; deletions: number; files: number; by: Record<FileKind, { additions: number; deletions: number; files: number }> };

export type WalkthroughPr = {
  key: string;
  repo: string;
  number: number;
  title: string;
  note: string;
  url: string;
  state: string;
  is_draft: number;
  checks: string | null;
  base_ref: string;
  /** The PR this one is stacked on, when that PR is open. */
  parent: string | null;
  stats: LineStats;
};

function lineStats(db: Database, pr: string): LineStats {
  const zero = () => ({ additions: 0, deletions: 0, files: 0 });
  const stats: LineStats = { ...zero(), by: { prod: zero(), test: zero(), migration: zero(), generated: zero() } };
  for (const f of fileRows(db, pr)) {
    const k = stats.by[classifyFile(f.path)];
    for (const t of [stats, k]) {
      t.additions += f.additions;
      t.deletions += f.deletions;
      t.files++;
    }
  }
  return stats;
}

export type WalkthroughDoc = {
  id: string;
  title: string;
  overview: string;
  updated_at: string;
  prs: WalkthroughPr[];
  steps: WalkthroughStep[];
};

export type WalkthroughSummary = { id: string; title: string; updated_at: string; prs: number; steps: number; done: number; stale: number };

function readWalkthrough(db: Database, id: string): WalkthroughDoc {
  const head = db.query<{ title: string; overview: string; updated_at: string }, [string]>("SELECT title, overview, updated_at FROM walkthroughs WHERE id = ?").get(id)!;
  const prs = db
    .query<{ key: string; note: string }, [string]>("SELECT pr AS key, note FROM walkthrough_prs WHERE walkthrough = ? ORDER BY position")
    .all(id)
    .map(({ key, note }): WalkthroughPr => {
      const p = summary(db, key);
      return {
        key,
        repo: p.repo,
        number: p.number,
        title: p.title,
        note,
        url: p.url,
        state: p.state,
        is_draft: p.is_draft,
        checks: p.checks,
        base_ref: p.base_ref,
        parent: p.parent,
        stats: lineStats(db, key),
      };
    });
  const steps = stepRows(db, id).map(({ anchor_text: _, sha: __, ...s }) => ({
    ...s,
    comments: s.pr && s.path && s.side && s.start_line && s.end_line ? commentCount(db, s.pr, s.path, s.side, s.start_line, s.end_line) : 0,
  }));
  return { id, ...head, prs, steps };
}

function listWalkthroughs(db: Database, pr?: string): WalkthroughSummary[] {
  return db
    .query<WalkthroughSummary, [string | null]>(
      `SELECT w.id, w.title, w.updated_at,
              (SELECT count(*) FROM walkthrough_prs p WHERE p.walkthrough = w.id) AS prs,
              (SELECT count(*) FROM walkthrough_steps s WHERE s.walkthrough = w.id) AS steps,
              (SELECT count(*) FROM walkthrough_steps s WHERE s.walkthrough = w.id AND s.done = 1) AS done,
              (SELECT count(*) FROM walkthrough_steps s WHERE s.walkthrough = w.id AND s.stale = 1) AS stale
       FROM walkthroughs w
       WHERE ?1 IS NULL OR w.id IN (SELECT walkthrough FROM walkthrough_prs WHERE pr = ?1)
       ORDER BY w.updated_at DESC`,
    )
    .all(pr ?? null);
}

async function walkthroughReport(ctx: OpContext, id: string) {
  const doc = readWalkthrough(ctx.db, id);
  const reports = await Promise.all(
    stepRows(ctx.db, id).map(async (s) => {
      const file = s.pr && s.path ? fileRows(ctx.db, s.pr).find((f) => f.path === s.path) : undefined;
      const lines = file && s.side ? await sideLines(ctx, s.pr!, file, s.side, headOf(ctx.db, s.pr!)).catch(() => undefined) : undefined;
      return reportStep(ctx.db, s, lines);
    }),
  );
  return { id, title: doc.title, prs: doc.prs.map((p) => p.key), overview: doc.overview, steps: reports };
}

export const reviewSetWalkthrough = defineOp({
  name: "review.set_walkthrough",
  description:
    "Write a guided walkthrough Hank reads in the reviewer: a markdown overview, then steps in reading order. One walkthrough can cover a single PR or a whole stack across repos; list them in `prs`, and give each code step its `pr`. A code step names a changed file and a range, best given by `match` (text on its first line) plus `end_match` or `lines`, so you never count lines; `start_line`/`end_line` also work. Hank sees the range highlighted with the code around it and every comment on it. Steps follow their code across pushes. Returns a report per step (first and last line of code it landed on, changed lines, comments, warnings): read it to check each step is where you meant. `dry_run` checks without saving. Replaces the whole walkthrough; steps that keep their id keep Hank's done tick. For one step use review.set_step. See review.guide.",
  input: z.object({
    id: WalkthroughId.optional(),
    title: z.string().min(1).max(200).optional(),
    prs: z
      .array(z.union([PrRef, z.object({ pr: PrRef, note: z.string().max(10_000) })]))
      .min(1)
      .max(80)
      .optional()
      .describe("The PRs covered, in reading order (e.g. a stack, bottom first). Give `{pr, note}` to add a short markdown note on what the PR does and how to read it, shown above its steps; keep code ranges in steps."),
    pr: PrRef.optional().describe("Shorthand for a walkthrough of one PR: id and prs become this PR, and title its title."),
    overview: z.string().max(40_000).default(""),
    steps: z.array(StepInput).max(300),
    dry_run: z.boolean().default(false),
    notify: Notify,
  }),
  handler: async (ctx, input) => {
    const { overview, steps, dry_run, notify } = input;
    const entries = input.prs?.map((p) => (typeof p === "string" ? { pr: p, note: "" } : p)) ?? (input.pr ? [{ pr: input.pr, note: "" }] : undefined);
    const prs = entries?.map((e) => e.pr);
    const notes = new Map(entries?.map((e) => [e.pr, e.note]));
    const id = input.id ?? input.pr;
    if (!prs || !id) throw new OpError("invalid_input", "give id, title and prs (or pr, for a walkthrough of one PR)");
    if (input.pr) await ensureSynced(ctx, [input.pr]);
    const title = input.title ?? (input.pr ? summary(ctx.db, input.pr).title : undefined);
    if (!title) throw new OpError("invalid_input", "a walkthrough needs a title");
    const ids = new Set<string>();
    for (const s of steps) {
      if (ids.has(s.id)) throw new OpError("invalid_input", `duplicate step id ${s.id}`);
      ids.add(s.id);
    }
    const order = [...new Set(prs)];
    await ensureSynced(ctx, order);
    const resolved = await resolveSteps(ctx, order, steps);
    const reports = resolved.map((r) => reportStep(ctx.db, asStep(r), r.file));
    if (dry_run) return { id, saved: false, steps: reports };
    ctx.db.transaction(() => {
      const done = new Set(ctx.db.query<{ id: string }, [string]>("SELECT id FROM walkthrough_steps WHERE walkthrough = ? AND done = 1").all(id).map((r) => r.id));
      ctx.db.run("DELETE FROM walkthrough_steps WHERE walkthrough = ?", [id]);
      ctx.db.run("DELETE FROM walkthrough_prs WHERE walkthrough = ?", [id]);
      ctx.db.run(
        "INSERT INTO walkthroughs (id, title, overview, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET title = excluded.title, overview = excluded.overview, updated_at = excluded.updated_at",
        [id, title, overview, now()],
      );
      order.forEach((pr, i) => ctx.db.run("INSERT INTO walkthrough_prs (walkthrough, pr, position, note) VALUES (?, ?, ?, ?)", [id, pr, i, notes.get(pr) ?? ""]));
      resolved.forEach((r, i) => writeStep(ctx.db, id, r, i, done.has(r.input.id)));
    })();
    ctx.emit("reviews", { walkthrough: id, action: "walkthrough" });
    if (notify) ctx.emit("notify", { title, body: notify, route: `reviews?pr=${encodeURIComponent(order[0]!)}&walkthrough=${encodeURIComponent(id)}` });
    return { id, saved: true, steps: reports };
  },
});

export const reviewSetStep = defineOp({
  name: "review.set_step",
  description:
    "Add or change one walkthrough step without resending the rest. Give only the fields to change; a new target (match, lines, path...) replaces the old one, on the same PR unless you give `pr`. `after` moves it after that step id (null puts it first); a new step goes last by default. Returns the step's report.",
  input: z.object({
    walkthrough: WalkthroughId.optional().describe("Defaults to the one-PR walkthrough of `pr`."),
    id: StepId,
    pr: PrRef.optional(),
    title: z.string().min(1).max(200).optional(),
    body: z.string().max(20_000).optional(),
    ...StepTarget,
    after: z.string().nullable().optional(),
    dry_run: z.boolean().default(false),
  }),
  handler: async (ctx, { walkthrough: given, id, pr, title, body, after, dry_run, ...target }) => {
    const walkthrough = given ?? pr;
    if (!walkthrough) throw new OpError("invalid_input", "give the step's walkthrough");
    walkthroughExists(ctx.db, walkthrough);
    const rows = stepRows(ctx.db, walkthrough);
    const old = rows.find((r) => r.id === id);
    if (!old && (title === undefined || body === undefined)) throw new OpError("invalid_input", `step ${id} is new, so it needs a title and body`);
    if (after && !rows.some((r) => r.id === after)) throw new OpError("not_found", `no step ${after} to put ${id} after`);
    const retarget = pr !== undefined || Object.values(target).some((v) => v !== undefined);
    const keep: Target = old?.path ? { path: old.path, side: old.side ?? undefined, start_line: old.start_line ?? undefined, end_line: old.end_line ?? undefined } : {};
    // A new range on the same file needn't repeat the path.
    const moved = retarget ? { ...target, path: target.path ?? (pr && pr !== old?.pr ? undefined : keep.path), side: target.side ?? (target.path ? undefined : keep.side) } : keep;
    const stepPr = pr ?? old?.pr ?? undefined;
    const input: StepInput = { id, pr: stepPr, title: title ?? old!.title, body: body ?? old!.body, ...moved };
    const prs = ctx.db.query<{ pr: string }, [string]>("SELECT pr FROM walkthrough_prs WHERE walkthrough = ? ORDER BY position").all(walkthrough).map((r) => r.pr);
    if (stepPr && !prs.includes(stepPr)) {
      await ensureSynced(ctx, [stepPr]);
      prs.push(stepPr);
    }
    const [r] = await resolveSteps(ctx, prs, [input]);
    // An untouched target keeps its anchor, so a stale step stays flagged until Claude points it somewhere.
    const report = reportStep(ctx.db, asStep(r!, retarget ? 0 : (old?.stale ?? 0)), r!.file);
    if (dry_run) return { walkthrough, saved: false, step: report };
    ctx.db.transaction(() => {
      if (stepPr) ctx.db.run("INSERT OR IGNORE INTO walkthrough_prs (walkthrough, pr, position) VALUES (?, ?, ?)", [walkthrough, stepPr, prs.length - 1]);
      const order = rows.map((x) => x.id).filter((x) => x !== id);
      const at = after === undefined ? (old ? rows.findIndex((x) => x.id === id) : order.length) : after === null ? 0 : order.indexOf(after) + 1;
      order.splice(at, 0, id);
      if (retarget || !old) writeStep(ctx.db, walkthrough, r!, at, !!old?.done);
      else ctx.db.run("UPDATE walkthrough_steps SET title = ?, body = ? WHERE walkthrough = ? AND id = ?", [input.title, input.body, walkthrough, id]);
      order.forEach((x, i) => ctx.db.run("UPDATE walkthrough_steps SET position = ? WHERE walkthrough = ? AND id = ?", [i, walkthrough, x]));
      ctx.db.run("UPDATE walkthroughs SET updated_at = ? WHERE id = ?", [now(), walkthrough]);
    })();
    ctx.emit("reviews", { walkthrough, action: "walkthrough" });
    return { walkthrough, saved: true, step: report };
  },
});

export const reviewRemoveStep = defineOp({
  name: "review.remove_step",
  description: "Take one step out of a walkthrough.",
  input: z.object({ walkthrough: WalkthroughId, id: z.string() }),
  handler: (ctx, { walkthrough, id }) => {
    const { changes } = ctx.db.run("DELETE FROM walkthrough_steps WHERE walkthrough = ? AND id = ?", [walkthrough, id]);
    if (!changes) throw new OpError("not_found", `step ${id} not found in ${walkthrough}`);
    ctx.emit("reviews", { walkthrough, action: "walkthrough" });
    return { walkthrough, id };
  },
});

export const reviewDeleteWalkthrough = defineOp({
  name: "review.delete_walkthrough",
  description: "Delete a walkthrough and its steps, e.g. one merged into a larger walkthrough. The PRs and their comments are untouched.",
  input: z.object({ id: WalkthroughId }),
  handler: (ctx, { id }) => {
    walkthroughExists(ctx.db, id);
    ctx.db.transaction(() => {
      ctx.db.run("DELETE FROM walkthrough_steps WHERE walkthrough = ?", [id]);
      ctx.db.run("DELETE FROM walkthrough_prs WHERE walkthrough = ?", [id]);
      ctx.db.run("DELETE FROM walkthroughs WHERE id = ?", [id]);
    })();
    ctx.emit("reviews", { walkthrough: id, action: "walkthrough" });
    return { id, deleted: true };
  },
});

export const reviewWalkthroughs = defineOp({
  name: "review.walkthroughs",
  description: "List walkthroughs, or only those covering one PR: id, title, PR and step counts, how many Hank has ticked, and how many a push left stale.",
  input: z.object({ pr: PrRef.optional() }),
  handler: ({ db }, { pr }) => listWalkthroughs(db, pr),
});

export const reviewWalkthrough = defineOp({
  name: "review.walkthrough",
  description:
    "Read a walkthrough back as Hank sees it now: each step's PR and range at the current head, its first and last line of code, and warnings, including steps a push left stale. Check it after pushing a fix (review.open with refresh moves the steps first).",
  input: z.object({ id: WalkthroughId.optional(), pr: PrRef.optional().describe("The one-PR walkthrough of this PR, instead of id."), check: z.boolean().default(true).describe("false returns the document as stored, without checking each step against the code.") }),
  handler: async (ctx, { id: given, pr, check }): Promise<WalkthroughDoc | Awaited<ReturnType<typeof walkthroughReport>>> => {
    const id = given ?? pr;
    if (!id) throw new OpError("invalid_input", "give id");
    walkthroughExists(ctx.db, id);
    return check ? walkthroughReport(ctx, id) : readWalkthrough(ctx.db, id);
  },
});

export const reviewFocus = defineOp({
  name: "review.focus",
  description:
    "Point Hank's reviewer at something while you talk in chat: a walkthrough step (`walkthrough` and `step`), or a PR's file and line range (highlighted with the code around it). Opens the PR in the reviewer if it is not open.",
  input: z.object({
    walkthrough: WalkthroughId.optional(),
    step: z.string().optional(),
    pr: PrRef.optional(),
    path: z.string().optional(),
    side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
    line: z.number().int().positive().optional(),
    end_line: z.number().int().positive().optional(),
  }),
  handler: (ctx, { walkthrough, step, pr, path, side, line, end_line }) => {
    if (step) {
      if (!walkthrough) throw new OpError("invalid_input", "a step needs its walkthrough");
      walkthroughExists(ctx.db, walkthrough);
      const s = stepRows(ctx.db, walkthrough).find((x) => x.id === step);
      if (!s) throw new OpError("not_found", `step ${step} not found in ${walkthrough}`);
      const at = s.pr ?? ctx.db.query<{ pr: string }, [string]>("SELECT pr FROM walkthrough_prs WHERE walkthrough = ? ORDER BY position").get(walkthrough)?.pr;
      ctx.emit("reviews", { pr: at, action: "focus", walkthrough, step });
      return { pr: at, focused: step };
    }
    if (!pr || !path || !line) throw new OpError("invalid_input", "give walkthrough and step, or pr, path and line");
    summary(ctx.db, pr);
    if (!fileRows(ctx.db, pr).some((f) => f.path === path)) throw new OpError("invalid_input", `${path} is not changed in ${pr}`);
    ctx.emit("reviews", { pr, action: "focus", path, side, line, end_line: end_line ?? line });
    return { pr, focused: `${path}:${line}` };
  },
});

const GUIDE = `# Reviewing PRs with Hank

The reviewer is a living document: Hank reads it in hankquarters while talking to you in Claude Code.

1. **Open** — \`review.open {pr: "owner/repo#123"}\` (or a PR URL). Read the code from a local checkout.
2. **Write the walkthrough** — \`review.set_walkthrough {id, title, prs, overview, steps}\`. One walkthrough can cover
   one PR or a whole stack, across repos: \`prs\` lists them bottom first, and each code step names its \`pr\`.
   The overview says what the work does and how to read it. Steps go in reading order; each is prose, or a range
   of a changed file:
   \`{id: "compile", pr: "acme/api#12", title, body, path, match: "def compile_rules(", end_match: "return sql"}\`
   or \`{..., match: "class Standard", lines: 40}\`. Prefer \`match\` over line numbers: it is checked against
   the file at the PR head and follows the code across pushes. Removed code: \`side: "LEFT"\`.
3. **Verify** — every write returns a report per step: \`where\`, the \`first\` and \`last\` line of code it landed
   on, changed lines and comments in range, and \`warnings\`. Read it; fix any step that landed wrong.
   \`dry_run: true\` checks without saving. \`review.walkthrough {id}\` reads the report back at any time;
   \`review.walkthroughs\` lists them.
4. **Keep it current** — change one step with \`review.set_step {walkthrough, id, ...}\` (only the fields that
   change; \`after\` reorders), drop one with \`review.remove_step\`. After pushing a fix, call
   \`review.open {pr, refresh: true}\`: steps, threads and drafts on that PR move to the new lines. Steps whose
   code could not be found are \`stale\`; re-point them.
5. **Talk** — point Hank's screen with \`review.focus {walkthrough, step}\` or \`{pr, path, line, end_line}\`. His
   questions arrive on the \`questions\` event topic (\`kind: "review"\`) and in \`review.questions\`; answer with
   \`review.comment {thread, text}\`. Comments for GitHub go in \`review.draft\`; only Hank posts them.
`;

export const reviewGuide = defineOp({
  name: "review.guide",
  description: "How to write and maintain a PR walkthrough for Hank: which ops to call, in what order, and how to check the result.",
  input: z.object({}),
  handler: () => ({ guide: GUIDE }),
});

export const reviewCheckStep = defineOp({
  name: "review.check_step",
  description: "Mark a walkthrough step as read or unread.",
  input: z.object({ walkthrough: WalkthroughId, id: z.string(), done: z.boolean() }),
  handler: (ctx, { walkthrough, id, done }) => {
    const { changes } = ctx.db.run("UPDATE walkthrough_steps SET done = ? WHERE walkthrough = ? AND id = ?", [done ? 1 : 0, walkthrough, id]);
    if (!changes) throw new OpError("not_found", `step ${id} not found in ${walkthrough}`);
    ctx.emit("reviews", { walkthrough, action: "step" });
    return { walkthrough, id, done };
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
  reviewSetStep,
  reviewRemoveStep,
  reviewWalkthroughs,
  reviewWalkthrough,
  reviewDeleteWalkthrough,
  reviewFocus,
  reviewGuide,
  reviewCheckStep,
  reviewComment,
  reviewResolve,
  reviewQuestions,
  reviewDraft,
  reviewEditDraft,
  reviewDeleteDraft,
  reviewSubmit,
];

