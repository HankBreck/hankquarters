const KEYWORDS = new Set(
  "const let var function return if else for while switch case break continue new class extends import export from default async await type interface enum implements public private protected readonly static throw try catch finally typeof instanceof in of null undefined true false this super yield as void".split(
    " ",
  ),
);

const TOKEN = /(\/\/.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d[\d_.]*\b)|([A-Za-z_$][\w$]*)/g;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Line-at-a-time highlighter for the benchmark. Real diffs will use tree-sitter over the whole
 * file; this only has to produce span-heavy HTML of realistic size.
 */
export function highlightLine(line: string): string {
  let out = "";
  let last = 0;
  for (const m of line.matchAll(TOKEN)) {
    const i = m.index ?? 0;
    out += escapeHtml(line.slice(last, i));
    const text = escapeHtml(m[0]);
    if (m[1]) out += `<span class="t-c">${text}</span>`;
    else if (m[2]) out += `<span class="t-s">${text}</span>`;
    else if (m[3]) out += `<span class="t-n">${text}</span>`;
    else if (KEYWORDS.has(m[0])) out += `<span class="t-k">${text}</span>`;
    else out += text;
    last = i + m[0].length;
  }
  return out + escapeHtml(line.slice(last));
}
