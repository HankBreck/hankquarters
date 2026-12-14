import type { ReactNode } from "react";

/**
 * A small markdown renderer that builds React elements, so note text can never inject HTML.
 * Covers what notes use: headings, paragraphs, lists, task lists, quotes, code, rules,
 * bold, italic, strikethrough, inline code and links.
 */
export function Markdown({ source, onToggleTask }: { source: string; onToggleTask?: (line: number) => void }) {
  return <>{blocks(source.split("\n"), onToggleTask)}</>;
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;

function blocks(lines: string[], onToggleTask?: (line: number) => void): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const key = i;

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(/^\s*(```|~~~)\s*(\S*)/);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) code.push(lines[i++]!);
      i++;
      out.push(
        <pre key={key} className="md-code">
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const Tag = `h${Math.min(heading[1]!.length, 4)}` as "h1";
      out.push(<Tag key={key}>{inline(heading[2]!)}</Tag>);
      i++;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(<hr key={key} />);
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) quoted.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      out.push(<blockquote key={key}>{blocks(quoted)}</blockquote>);
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: ReactNode[] = [];
      while (i < lines.length && LIST_ITEM.test(lines[i]!)) {
        const [, , , text] = lines[i]!.match(LIST_ITEM)!;
        const task = text!.match(TASK);
        const lineNo = i;
        items.push(
          task ? (
            <li key={i} className="md-task">
              <button
                role="checkbox"
                aria-checked={task[1] !== " "}
                className="check"
                onClick={() => onToggleTask?.(lineNo)}
                disabled={!onToggleTask}
              />
              <span className={task[1] !== " " ? "md-task-done" : undefined}>{inline(task[2]!)}</span>
            </li>
          ) : (
            <li key={i}>{inline(text!)}</li>
          ),
        );
        i++;
      }
      out.push(ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>);
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|\s*>|\s*```|\s*~~~)/.test(lines[i]!) && !LIST_ITEM.test(lines[i]!)) {
      para.push(lines[i++]!);
    }
    out.push(<p key={key}>{para.flatMap((l, n) => (n ? [<br key={`b${n}`} />, ...inline(l)] : inline(l)))}</p>);
  }
  return out;
}

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(~~[^~]+~~)|(\[[^\]]+\]\([^)\s]+\))|(https?:\/\/[^\s<>)]+)/g;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const [token] = m;
    const k = m.index;
    if (m[1]) out.push(<code key={k}>{token.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(token.slice(2, -2))}</strong>);
    else if (m[3]) out.push(<em key={k}>{inline(token.slice(1, -1))}</em>);
    else if (m[4]) out.push(<s key={k}>{inline(token.slice(2, -2))}</s>);
    else if (m[5]) {
      const [, label, href] = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)!;
      out.push(link(href!, inline(label!), k));
    } else out.push(link(token, token, k));
    last = k + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function link(href: string, label: ReactNode, key: number): ReactNode {
  if (!/^(https?:|mailto:)/i.test(href)) return <span key={key}>{label}</span>;
  return (
    <a key={key} href={href} target="_blank" rel="noreferrer">
      {label}
    </a>
  );
}

/** Flips the `[ ]` / `[x]` on one line of the source. */
export function toggleTask(source: string, line: number): string {
  const lines = source.split("\n");
  lines[line] = lines[line]!.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]/, (_, lead, mark) => `${lead}[${mark === " " ? "x" : " "}]`);
  return lines.join("\n");
}
