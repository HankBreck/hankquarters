export type GhPr = {
  repo: string;
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  state: string;
  is_draft: boolean;
  base_ref: string;
  head_ref: string;
  head_sha: string;
  additions: number;
  deletions: number;
  changed_files: number;
  review_decision: string | null;
  checks: string | null;
  gh_updated_at: string;
};

export type GhFile = { path: string; old_path: string | null; status: string; additions: number; deletions: number; patch: string | null };

export type GhComment = { author: string; body: string; created_at: string; url: string };

export type GhThread = {
  id: string;
  path: string;
  side: "LEFT" | "RIGHT";
  line: number | null;
  start_line: number | null;
  resolved: boolean;
  outdated: boolean;
  comments: GhComment[];
};

export type GhReviewComment = { path: string; line: number; side: "LEFT" | "RIGHT"; start_line?: number; start_side?: "LEFT" | "RIGHT"; body: string };

export type GhReview = { commit_id: string; event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES"; body: string; comments: GhReviewComment[] };

/** Everything the daemon asks of GitHub, so tests can stand in a fake. */
export interface GitHub {
  viewer(): Promise<string>;
  search(query: string): Promise<GhPr[]>;
  pr(repo: string, number: number): Promise<{ pr: GhPr; threads: GhThread[] }>;
  files(repo: string, number: number): Promise<GhFile[]>;
  /** A file's text at a commit. */
  contents(repo: string, sha: string, path: string): Promise<string>;
  submitReview(repo: string, number: number, review: GhReview): Promise<{ url: string }>;
}

const PR_FIELDS = `number title url state isDraft author { login } baseRefName headRefName headRefOid
  additions deletions changedFiles updatedAt reviewDecision repository { nameWithOwner }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

const SEARCH = `query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${PR_FIELDS} } } } }`;

const DETAIL = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  ${PR_FIELDS} body
  reviewThreads(first: 100) { nodes { id isResolved isOutdated path line startLine diffSide
    comments(first: 50) { nodes { author { login } body createdAt url } } } }
} } }`;

function toPr(n: any): GhPr {
  return {
    repo: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    body: n.body ?? "",
    url: n.url,
    author: n.author?.login ?? "ghost",
    state: n.state,
    is_draft: n.isDraft,
    base_ref: n.baseRefName,
    head_ref: n.headRefName,
    head_sha: n.headRefOid,
    additions: n.additions,
    deletions: n.deletions,
    changed_files: n.changedFiles,
    review_decision: n.reviewDecision ?? null,
    checks: n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
    gh_updated_at: n.updatedAt,
  };
}

// launchd starts the daemon with a minimal PATH that leaves out Homebrew.
const GH_PATH = process.env.PATH + ":/opt/homebrew/bin:/usr/local/bin";

async function gh(args: string[], input?: string, raw = false): Promise<any> {
  const bin = Bun.which("gh", { PATH: GH_PATH });
  if (!bin) throw new Error("the GitHub CLI (gh) is not installed");
  const proc = Bun.spawn([bin, ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PATH: GH_PATH, GH_PROMPT_DISABLED: "1" },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(err.trim() || `gh exited with ${code}`);
  if (raw) return out;
  return out ? JSON.parse(out) : null;
}

const graphql = (query: string, vars: Record<string, string | number>) =>
  gh(["api", "graphql", "-f", `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => [typeof v === "number" ? "-F" : "-f", `${k}=${v}`])]);

export function ghCli(): GitHub {
  let login: Promise<string> | undefined;
  return {
    viewer: () => (login ??= gh(["api", "user"]).then((u) => u.login as string)),
    async search(query) {
      const res = await graphql(SEARCH, { q: query });
      return (res.data.search.nodes as any[]).filter((n) => n.number).map(toPr);
    },
    async pr(repo, number) {
      const [owner, name] = repo.split("/") as [string, string];
      const res = await graphql(DETAIL, { owner, name, number });
      const n = res.data.repository.pullRequest;
      const threads: GhThread[] = n.reviewThreads.nodes.map((t: any) => ({
        id: t.id,
        path: t.path,
        side: t.diffSide,
        line: t.line,
        start_line: t.startLine,
        resolved: t.isResolved,
        outdated: t.isOutdated,
        comments: t.comments.nodes.map((c: any) => ({ author: c.author?.login ?? "ghost", body: c.body, created_at: c.createdAt, url: c.url })),
      }));
      return { pr: toPr(n), threads };
    },
    async files(repo, number) {
      const pages: any[][] = await gh(["api", `repos/${repo}/pulls/${number}/files?per_page=100`, "--paginate", "--slurp"]);
      return pages.flat().map((f) => ({
        path: f.filename,
        old_path: f.previous_filename ?? null,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        patch: f.patch ?? null,
      }));
    },
    contents: (repo, sha, path) =>
      gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`], undefined, true),
    async submitReview(repo, number, review) {
      const res = await gh(["api", `repos/${repo}/pulls/${number}/reviews`, "--method", "POST", "--input", "-"], JSON.stringify(review));
      return { url: res.html_url };
    },
  };
}
