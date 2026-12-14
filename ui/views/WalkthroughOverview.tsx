import type { FileKind } from "../../server/diff/classify.ts";
import type { LineStats, WalkthroughDoc, WalkthroughPr } from "../../server/ops/reviews.ts";
import { useOp } from "../lib/api.ts";
import { Markdown } from "../notes/markdown.tsx";

const KINDS: { kind: FileKind; label: string }[] = [
  { kind: "prod", label: "Production" },
  { kind: "migration", label: "Migrations" },
  { kind: "test", label: "Tests" },
  { kind: "generated", label: "Generated" },
];

const lines = (s: { additions: number; deletions: number }) => s.additions + s.deletions;
/** Lines a reviewer has to read: everything but tests and generated code. */
const real = (s: LineStats) => ({
  additions: s.by.prod.additions + s.by.migration.additions,
  deletions: s.by.prod.deletions + s.by.migration.deletions,
});
const fmt = (n: number) => n.toLocaleString();

function sum(stats: LineStats[]): LineStats {
  const zero = () => ({ additions: 0, deletions: 0, files: 0 });
  const out: LineStats = { ...zero(), by: { prod: zero(), test: zero(), migration: zero(), generated: zero() } };
  for (const s of stats) {
    for (const [to, from] of [[out, s], ...KINDS.map(({ kind }) => [out.by[kind], s.by[kind]] as const)] as const) {
      to.additions += from.additions;
      to.deletions += from.deletions;
      to.files += from.files;
    }
  }
  return out;
}

function Counts({ s }: { s: { additions: number; deletions: number } }) {
  return (
    <span className="counts">
      <span className="plus">+{fmt(s.additions)}</span> <span className="minus">−{fmt(s.deletions)}</span>
    </span>
  );
}

/** The makeup of a change: one segment per kind of file, as wide as its share of `scale` lines. */
function Makeup({ stats, scale }: { stats: LineStats; scale: number }) {
  return (
    <div className="makeup" style={{ width: `${Math.max(2, (lines(stats) / scale) * 100)}%` }}>
      {KINDS.map(({ kind, label }) => {
        const k = stats.by[kind];
        return lines(k) ? (
          <span
            key={kind}
            className={`makeup-seg kind-${kind}`}
            style={{ flexGrow: lines(k) }}
            title={`${label}: +${fmt(k.additions)} −${fmt(k.deletions)} in ${k.files} ${k.files === 1 ? "file" : "files"}`}
          />
        ) : null;
      })}
    </div>
  );
}

function Legend({ total }: { total: LineStats }) {
  return (
    <div className="makeup-legend">
      {KINDS.map(({ kind, label }) => (
        <span key={kind}>
          <span className={`legend-swatch kind-${kind}`} />
          {label} <Counts s={total.by[kind]} />
        </span>
      ))}
    </div>
  );
}

export function WalkthroughOverview({ id, onOpen }: { id: string; onOpen: (pr: string, step?: string) => void }) {
  const { data: doc, error } = useOp<WalkthroughDoc>("review.walkthrough", { id, check: false }, ["reviews"]);
  if (error) return <div className="note-placeholder error">{error}</div>;
  if (!doc) return <div className="note-placeholder">Loading…</div>;

  const total = sum(doc.prs.map((p) => p.stats));
  const scale = Math.max(1, ...doc.prs.map((p) => lines(p.stats)));
  const stacks = [...new Set(doc.prs.map((p) => p.repo))].map((repo) => doc.prs.filter((p) => p.repo === repo));
  const stepsOf = (pr: string) => doc.steps.filter((s) => s.pr === pr);
  const resume = doc.steps.find((s) => !s.done && s.pr) ?? doc.steps.find((s) => s.pr);
  const done = doc.steps.filter((s) => s.done).length;

  const row = (p: WalkthroughPr, i: number, stack: WalkthroughPr[]) => {
    const steps = stepsOf(p.key);
    const r = real(p.stats);
    // A PR not stacked on the row above it starts a branch of the stack.
    const forked = i > 0 && p.parent !== stack[i - 1]!.key;
    return (
      <tr key={p.key} onMouseDown={() => onOpen(p.key, (steps.find((s) => !s.done) ?? steps[0])?.id)}>
        <td className="wo-num">{i + 1}</td>
        <td className="wo-title">
          <span className="mono">#{p.number}</span>
          {forked && p.parent && <span className="chip">on #{p.parent.split("#")[1]}</span>} {p.title}
        </td>
        <td className="num">{p.stats.files}</td>
        <td className="num">
          <Counts s={p.stats} />
        </td>
        <td className="num strong">
          <Counts s={r} />
        </td>
        <td className="wo-bar">
          <Makeup stats={p.stats} scale={scale} />
        </td>
        <td className="num muted">{steps.length ? `${steps.filter((s) => s.done).length}/${steps.length}` : "–"}</td>
      </tr>
    );
  };

  return (
    <div className="walk-overview-page">
      <div className="wo-head">
        <div>
          <h1>{doc.title}</h1>
          <div className="wo-sub">
            {doc.prs.length} PRs · {total.files} files · <Counts s={total} /> · real <Counts s={real(total)} /> · {done}/{doc.steps.length} steps read
          </div>
        </div>
        {resume?.pr && (
          <button className="tool-button primary" onClick={() => onOpen(resume.pr!, resume.id)}>
            {done ? "Resume" : "Start"} Walkthrough
          </button>
        )}
      </div>
      <Legend total={total} />
      {stacks.map((stack) => {
        const t = sum(stack.map((p) => p.stats));
        return (
          <section key={stack[0]!.repo} className="wo-stack">
            <div className="wo-stack-head">
              <b>{stack[0]!.repo.split("/")[1]}</b>
              <span>
                {stack.length} PRs · <Counts s={t} /> · real <Counts s={real(t)} />
              </span>
            </div>
            <table className="wo-table">
              <thead>
                <tr>
                  <th />
                  <th>Pull request</th>
                  <th className="num">Files</th>
                  <th className="num">All lines</th>
                  <th className="num">Real lines</th>
                  <th>Makeup</th>
                  <th className="num">Steps</th>
                </tr>
              </thead>
              <tbody>{stack.map(row)}</tbody>
            </table>
          </section>
        );
      })}
      {doc.overview && (
        <div className="md wo-overview">
          <Markdown source={doc.overview} />
        </div>
      )}
    </div>
  );
}
