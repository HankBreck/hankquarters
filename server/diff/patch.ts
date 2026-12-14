export type PatchLine = { kind: "context" | "add" | "del"; old: number; new: number; text: string };
export type PatchHunk = { header: string; lines: PatchLine[] };

/** Parses the hunks of one file's patch, as GitHub's files API returns it (no `diff --git` header). */
export function parsePatch(patch: string): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const line of patch.split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      hunks.push({ header: line, lines: [] });
      continue;
    }
    const current = hunks.at(-1);
    if (!current) continue;
    if (line.startsWith("+")) current.lines.push({ kind: "add", old: 0, new: newNo++, text: line.slice(1) });
    else if (line.startsWith("-")) current.lines.push({ kind: "del", old: oldNo++, new: 0, text: line.slice(1) });
    else if (line.startsWith(" ")) current.lines.push({ kind: "context", old: oldNo++, new: newNo++, text: line.slice(1) });
  }
  return hunks;
}

export type Side = "LEFT" | "RIGHT";

/** The text of a line as GitHub numbers it: RIGHT is the new file, LEFT the old one. */
export function lineAt(hunks: PatchHunk[], side: Side, line: number): string | undefined {
  for (const h of hunks) {
    for (const l of h.lines) {
      if (side === "RIGHT" ? l.new === line : l.old === line && l.kind !== "add") return l.text;
    }
  }
  return undefined;
}

/** Where a line with this text sits now: the match nearest its old number, if any. */
export function relocate(hunks: PatchHunk[], side: Side, line: number, text: string): number | undefined {
  let best: number | undefined;
  for (const h of hunks) {
    for (const l of h.lines) {
      const n = side === "RIGHT" ? l.new : l.kind === "add" ? 0 : l.old;
      if (n && l.text === text && (best === undefined || Math.abs(n - line) < Math.abs(best - line))) best = n;
    }
  }
  return best;
}
