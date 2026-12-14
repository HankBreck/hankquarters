import { useEffect, useMemo, useRef, useState } from "react";
import { type Command, useCommandList } from "../lib/commands.ts";
import { SearchIcon } from "./icons.tsx";

/** Matches when the query's characters appear in order; earlier and tighter matches rank higher. */
function score(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 1;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return 0;
    gaps += found - ti;
    ti = found + 1;
  }
  return 1 / (1 + gaps + t.indexOf(q[0]!) * 0.1);
}

export function Palette({ onClose }: { onClose: () => void }) {
  const commands = useCommandList();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(
    () =>
      commands
        .map((c) => ({ c, s: score(query, `${c.group} ${c.title}`) }))
        .filter((m) => m.s > 0)
        .sort((a, b) => b.s - a.s)
        .map((m) => m.c),
    [commands, query],
  );

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index]);

  function run(command: Command | undefined) {
    if (!command) return;
    onClose();
    command.run();
  }

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-input">
          <SearchIcon />
          <input
            autoFocus
            placeholder="Type a command"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") setIndex((i) => Math.min(i + 1, matches.length - 1));
              else if (e.key === "ArrowUp") setIndex((i) => Math.max(i - 1, 0));
              else if (e.key === "Enter") run(matches[index]);
              else if (e.key === "Escape") onClose();
              else return;
              e.preventDefault();
            }}
          />
        </div>
        <div className="palette-list" ref={listRef}>
          {matches.map((c, i) => (
            <div
              key={c.id}
              className={i === index ? "palette-item selected" : "palette-item"}
              onMouseMove={() => setIndex(i)}
              onClick={() => run(c)}
            >
              <span className="palette-group">{c.group}</span>
              <span className="palette-title">{c.title}</span>
              {c.shortcut && <kbd>{c.shortcut}</kbd>}
            </div>
          ))}
          {matches.length === 0 && <div className="palette-empty">No matching commands</div>}
        </div>
      </div>
    </div>
  );
}
