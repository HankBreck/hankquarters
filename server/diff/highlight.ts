const KEYWORDS = new Set(
  "const let var function return if else for while switch case break continue new class extends import export from default async await type interface enum implements public private protected readonly static throw try catch finally typeof instanceof in of null undefined true false this super yield as void".split(
    " ",
  ),
);

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

type Lang = { token: RegExp; keywords: Set<string>; lower?: boolean };

const STRINGS = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\`(?:[^\`\\]|\\.)*\``;

function lang(comment: string, keywords: string, lower = false): Lang {
  const source = `(${comment}.*$)|(${STRINGS})|(\\b\\d[\\d_.]*\\b)|([A-Za-z_$][\\w$]*)`;
  return { token: new RegExp(source, "g"), keywords: new Set(keywords.split(" ")), lower };
}

const C_LIKE = lang("\\/\\/", [...KEYWORDS].join(" ") + " func go defer package struct chan fn mut impl pub use mod match where");
const LANGS: Record<string, Lang> = {
  py: lang("#", "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case self"),
  sh: lang("#", "if then else elif fi for while do done case esac function return in export local"),
  yaml: lang("#", "true false null yes no"),
  sql: lang("--", "select from where and or not null is in as join left right inner outer on group by order having limit with union all insert into values update set delete create table view alter drop case when then else end distinct over partition coalesce cast", true),
};
const BY_EXTENSION: Record<string, Lang> = {
  py: LANGS.py!, pyi: LANGS.py!, sh: LANGS.sh!, bash: LANGS.sh!, zsh: LANGS.sh!, toml: LANGS.yaml!,
  yml: LANGS.yaml!, yaml: LANGS.yaml!, sql: LANGS.sql!, rb: LANGS.sh!, tf: LANGS.sh!, dockerfile: LANGS.sh!,
};

function highlightWith(line: string, { token, keywords, lower }: Lang): string {
  let out = "";
  let last = 0;
  for (const m of line.matchAll(token)) {
    const i = m.index ?? 0;
    out += escapeHtml(line.slice(last, i));
    const text = escapeHtml(m[0]);
    if (m[1]) out += `<span class="t-c">${text}</span>`;
    else if (m[2]) out += `<span class="t-s">${text}</span>`;
    else if (m[3]) out += `<span class="t-n">${text}</span>`;
    else if (keywords.has(lower ? m[0].toLowerCase() : m[0])) out += `<span class="t-k">${text}</span>`;
    else out += text;
    last = i + m[0].length;
  }
  return out + escapeHtml(line.slice(last));
}

/**
 * Line-at-a-time highlighter: comments, strings, numbers and keywords only. A construct that spans
 * lines, such as a docstring, is coloured line by line.
 */
export function highlightLine(line: string): string {
  return highlightWith(line, C_LIKE);
}

/** The highlighter for a file, chosen by its extension; unknown files get the C-like rules. */
export function highlighterFor(path: string): (line: string) => string {
  const name = path.split("/").at(-1)!.toLowerCase();
  const spec = BY_EXTENSION[name.includes(".") ? name.split(".").at(-1)! : name] ?? C_LIKE;
  return (line) => highlightWith(line, spec);
}
