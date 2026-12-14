import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, type App } from "../server/app.ts";
import { RowKind } from "../server/diff/rows.ts";
import type { GhFile, GhPr, GhReview, GitHub } from "../server/github.ts";

const pr = (number: number, base: string, head: string, sha = `sha-${number}`): GhPr => ({
  repo: "acme/widgets",
  number,
  title: `PR ${number}`,
  body: "",
  url: `https://github.com/acme/widgets/pull/${number}`,
  author: "hank",
  state: "OPEN",
  is_draft: false,
  base_ref: base,
  head_ref: head,
  head_sha: sha,
  additions: 3,
  deletions: 1,
  changed_files: 1,
  review_decision: null,
  checks: "SUCCESS",
  gh_updated_at: "2026-12-01T00:00:00Z",
});

const PATCH_V1 = "@@ -1,3 +1,4 @@\n import x\n-old()\n+fresh()\n+extra()\n keep()";
// A later push adds two lines above, so `extra()` moves from line 3 to 5, and `fresh()` is gone.
const PATCH_V2 = "@@ -1,3 +1,6 @@\n import x\n+one()\n+two()\n-old()\n+renamed()\n+extra()\n keep()";

const fake = {
  prs: [pr(1, "main", "layer-1"), pr(2, "layer-1", "layer-2")],
  files: new Map<number, GhFile[]>([[2, [{ path: "src/app.py", old_path: null, status: "modified", additions: 2, deletions: 1, patch: PATCH_V1 }]]]),
  submitted: [] as GhReview[],
  blobs: new Map<string, string>(),
};

const github: GitHub = {
  viewer: async () => "hank",
  search: async (q) => (q.includes("author:@me") && !q.includes("-author") ? fake.prs : []),
  pr: async (_repo, number) => ({ pr: { ...fake.prs.find((p) => p.number === number)!, body: "Why this change" }, threads: [] }),
  files: async (_repo, number) => fake.files.get(number) ?? [],
  contents: async (_repo, sha) => fake.blobs.get(sha) ?? "import x\none()\ntwo()\nrenamed()\nextra()\nkeep()\nafter_a()\nafter_b()\n",
  submitReview: async (_repo, _number, review) => {
    fake.submitted.push(review);
    return { url: "https://github.com/acme/widgets/pull/2#review" };
  },
};

let app: App;
let ws: WebSocket;
const events: { topic: string; data: any }[] = [];

beforeAll(async () => {
  app = startApp({ port: 0, dataDir: mkdtempSync(join(tmpdir(), "hq-reviews-")), release: "test", github });
  ws = new WebSocket(`${app.url.replace("http", "ws")}/api/events`);
  ws.onmessage = (e) => events.push(JSON.parse(e.data));
  await new Promise((r) => (ws.onopen = r));
});
afterAll(() => {
  ws.close();
  return app.stop();
});

async function op(name: string, input: unknown = {}) {
  const res = await fetch(`${app.url}/api/ops/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return { status: res.status, body: (await res.json()) as any };
}

test("a stacked PR syncs, renders its diff, and local anchors follow their line across a push", async () => {
  await op("review.sync");
  const list = (await op("review.list")).body.result;
  expect(list.prs.map((p: any) => [p.key, p.parent])).toEqual([
    ["acme/widgets#1", null],
    ["acme/widgets#2", "acme/widgets#1"],
  ]);

  const review = (await op("review.open", { pr: "https://github.com/acme/widgets/pull/2/files" })).body.result;
  expect(review.pr.body).toBe("Why this change");
  expect(review.stack.map((s: any) => s.number)).toEqual([1, 2]);
  const diff = (await op("review.diff", { pr: "acme/widgets#2" })).body.result;
  expect(diff.rows.map((r: any) => r[0])).toEqual([RowKind.File, RowKind.Hunk, RowKind.Context, RowKind.Del, RowKind.Add, RowKind.Add, RowKind.Context]);
  expect(diff.rows[2][3]).toContain('<span class="t-k">import</span>');

  expect((await op("review.comment", { pr: "acme/widgets#2", path: "src/app.py", line: 9, text: "?" })).status).toBe(400);
  const moved = (await op("review.comment", { pr: "acme/widgets#2", path: "src/app.py", line: 3, text: "Why extra?", author: "hank" })).body.result.thread;
  const gone = (await op("review.comment", { pr: "acme/widgets#2", path: "src/app.py", line: 2, text: "Name?", author: "hank" })).body.result.thread;
  await op("review.draft", { pr: "acme/widgets#2", path: "src/app.py", side: "LEFT", line: 2, body: "Was old() still used?" });

  fake.prs[1] = { ...fake.prs[1]!, head_sha: "sha-2b", gh_updated_at: "2026-12-02T00:00:00Z" };
  fake.files.set(2, [{ path: "src/app.py", old_path: null, status: "modified", additions: 4, deletions: 1, patch: PATCH_V2 }]);
  await op("review.sync");

  const after = (await op("review.get", { pr: "acme/widgets#2" })).body.result;
  const byId = new Map(after.threads.map((t: any) => [t.id, t]));
  expect(byId.get(moved)).toMatchObject({ line: 5, outdated: 0 });
  expect(byId.get(gone)).toMatchObject({ outdated: 1 });
  expect(after.drafts[0]).toMatchObject({ side: "LEFT", line: 2, outdated: 0 });
});

test("Hank's question reaches Claude and clears once answered; drafts post to GitHub only through submit, which MCP cannot call", async () => {
  const asked = (await op("review.comment", { pr: "acme/widgets#2", text: "Is this ready?", author: "hank" })).body.result.thread;
  expect(events.some((e) => e.topic === "questions" && e.data.kind === "review" && e.data.thread === asked)).toBe(true);
  expect((await op("review.questions")).body.result.map((q: any) => q.thread)).toContain(asked);
  await op("review.comment", { thread: asked, text: "Yes, once CI is green." });
  expect((await op("review.questions")).body.result.map((q: any) => q.thread)).not.toContain(asked);

  const mcp = await fetch(`${app.url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }).then((r) => r.json() as any);
  const tools = mcp.result.tools.map((t: any) => t.name);
  expect(tools).toContain("review_draft");
  expect(tools).not.toContain("review_submit");

  const res = await op("review.submit", { pr: "acme/widgets#2", event: "COMMENT", body: "Looks good" });
  expect(res.body.result.comments).toBe(1);
  expect(fake.submitted[0]).toMatchObject({ commit_id: "sha-2b", event: "COMMENT", comments: [{ path: "src/app.py", line: 2, side: "LEFT", body: "Was old() still used?" }] });
  expect((await op("review.get", { pr: "acme/widgets#2" })).body.result.drafts).toEqual([]);
});

test("context comes from the file at the head, Hank can ask about it, but only diff lines can become GitHub comments", async () => {
  const ctx = (await op("review.context", { pr: "acme/widgets#2", path: "src/app.py", from: 7, to: 100 })).body.result;
  expect(ctx).toMatchObject({ total: 8, from: 7 });
  expect(ctx.lines).toEqual(["after_a()", "after_b()"]);
  expect((await op("review.comment", { pr: "acme/widgets#2", path: "src/app.py", line: 8, text: "Why here?", author: "hank" })).status).toBe(200);
  const draft = await op("review.draft", { pr: "acme/widgets#2", path: "src/app.py", line: 8, body: "x" });
  expect(draft.status).toBe(400);
  expect(draft.body.error.message).toContain("GitHub only takes comments on lines in the diff");
});

test("a walkthrough spans a stack: steps name their PR, and Hank's ticks survive a rewrite", async () => {
  fake.files.set(1, [{ path: "src/base.py", old_path: null, status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+def base():\n+    pass" }]);
  fake.blobs.set("sha-1", "def base():\n    pass\n");
  const doc = (step: object) => ({
    id: "stack",
    title: "The stack",
    prs: [{ pr: "acme/widgets#1", note: "Read the base first" }, "acme/widgets#2"],
    overview: "Why",
    steps: [{ id: "intro", title: "Intro", body: "Prose only" }, { id: "base", pr: "acme/widgets#1", title: "Base", body: "", path: "src/base.py", match: "def base", lines: 2 }, step],
  });
  const core = { id: "core", title: "Core", body: "", path: "src/app.py", match: "renamed", lines: 1 };
  expect((await op("review.set_walkthrough", doc(core))).body.error.message).toContain("say which PR");
  // PR 1 was never opened; posting the walkthrough fetches it.
  const posted = (await op("review.set_walkthrough", doc({ ...core, pr: "acme/widgets#2" }))).body.result;
  expect(posted.steps.map((s: any) => [s.id, s.pr, s.where])).toEqual([
    ["intro", null, null],
    ["base", "acme/widgets#1", "src/base.py:1-2"],
    ["core", "acme/widgets#2", "src/app.py:4-4"],
  ]);
  await op("review.check_step", { walkthrough: "stack", id: "base", done: true });
  await op("review.set_walkthrough", doc({ ...core, pr: "acme/widgets#2" }));
  const seen = (await op("review.get", { pr: "acme/widgets#2" })).body.result.walkthroughs[0];
  expect(seen.prs.map((p: any) => p.note)).toEqual(["Read the base first", ""]);
  expect(seen.steps.map((s: any) => [s.id, s.done])).toEqual([
    ["intro", 0],
    ["base", 1],
    ["core", 0],
  ]);
  expect((await op("review.list")).body.result.walkthroughs[0]).toMatchObject({ id: "stack", prs: 2, steps: 3, done: 1 });
  await op("review.delete_walkthrough", { id: "stack" });
  expect((await op("review.get", { pr: "acme/widgets#2" })).body.result.walkthroughs).toEqual([]);
});

test("steps found by their code report where they landed, follow it across a push, and go stale when it is gone", async () => {
  const pr = "acme/widgets#2";
  const base = { id: "w", title: "W", prs: [pr] };
  const ambiguous = await op("review.set_walkthrough", { ...base, steps: [{ id: "x", title: "X", body: "", path: "src/app.py", match: "()", lines: 1 }] });
  expect(ambiguous.body.error.message).toContain("is on lines 2, 3, 4");
  const core = { id: "core", title: "Core", body: "", path: "src/app.py", match: "renamed", end_match: "extra" };
  const posted = (await op("review.set_walkthrough", { ...base, steps: [core, { id: "gone", title: "Gone", body: "", path: "src/app.py", match: "one()", lines: 1 }] })).body.result;
  expect(posted.steps[0]).toMatchObject({ where: "src/app.py:4-5", first: "renamed()", last: "extra()", changed_lines: 2, warnings: [] });

  // The fix drops one() and two() and adds an import, so the core step moves up a line.
  fake.prs[1] = { ...fake.prs[1]!, head_sha: "sha-2c", gh_updated_at: "2026-12-03T00:00:00Z" };
  fake.files.set(2, [{ path: "src/app.py", old_path: null, status: "modified", additions: 3, deletions: 1, patch: "@@ -1,3 +1,5 @@\n import x\n+import y\n-old()\n+renamed()\n+extra()\n keep()" }]);
  fake.blobs.set("sha-2c", "import x\nimport y\nrenamed()\nextra()\nkeep()\n");
  await op("review.open", { pr, refresh: true });
  const after = (await op("review.walkthrough", { id: "w" })).body.result.steps;
  expect(after.map((s: any) => [s.id, s.where, s.stale])).toEqual([
    ["core", "src/app.py:3-4", false],
    ["gone", "src/app.py:2-2", true],
  ]);

  const fixed = (await op("review.set_step", { walkthrough: "w", id: "gone", match: "import y", lines: 1, after: null })).body.result.step;
  expect(fixed).toMatchObject({ first: "import y", stale: false });
  expect((await op("review.walkthrough", { id: "w", check: false })).body.result.steps.map((s: any) => s.id)).toEqual(["gone", "core"]);

  // The one-PR shape from before walkthroughs spanned PRs still works.
  expect((await op("review.set_walkthrough", { pr, steps: [core] })).body.result).toMatchObject({ id: pr, saved: true });
  expect((await op("review.check_step", { walkthrough: pr, id: "core", done: true })).status).toBe(200);

  await op("review.focus", { walkthrough: "w", step: "core" });
  expect(events.some((e) => e.topic === "reviews" && e.data.action === "focus" && e.data.step === "core" && e.data.pr === pr)).toBe(true);
});
