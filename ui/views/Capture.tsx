import { useEffect, useRef, useState } from "react";
import { TodayIcon } from "../components/icons.tsx";
import { call } from "../lib/api.ts";
import { desktop } from "../lib/desktop.ts";

/** The global quick-capture panel (⌥⇧Space): type, Enter, and it is gone. */
export function Capture() {
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.documentElement.classList.add("capture");
    return desktop?.onCommand((command) => {
      if (command !== "capture:reset") return;
      setText("");
      input.current?.focus();
    });
  }, []);

  async function save(list: "today" | "backlog") {
    if (!text.trim()) return desktop?.hideCapture();
    await call("todos.add", { text, list });
    setText("");
    desktop?.hideCapture();
  }

  return (
    <div className="capture-panel">
      <TodayIcon />
      <input
        ref={input}
        autoFocus
        value={text}
        placeholder="New todo — Return for Today, ⇧Return for Backlog"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save(e.shiftKey ? "backlog" : "today");
          if (e.key === "Escape") desktop?.hideCapture();
        }}
      />
    </div>
  );
}
