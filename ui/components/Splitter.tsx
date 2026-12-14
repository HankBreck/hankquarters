import { useEffect, useState } from "react";

/** A column width that survives reloads. */
export function useStoredWidth(key: string, initial: number) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(key)) || initial);
  useEffect(() => localStorage.setItem(key, String(width)), [key, width]);
  return [width, setWidth] as const;
}

/**
 * A drag handle on one edge of a column; double-click puts the column back to its default width.
 * `edge` is the side of the column the handle sits on, so a left-edge handle widens as it moves left.
 */
export function Splitter({
  width,
  onChange,
  initial,
  min,
  max,
  edge,
}: {
  width: number;
  onChange: (width: number) => void;
  initial: number;
  min: number;
  max: number;
  edge: "left" | "right";
}) {
  return (
    <div
      className={`splitter splitter-${edge}`}
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      onDoubleClick={() => onChange(initial)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const el = e.currentTarget;
        const startX = e.clientX;
        el.setPointerCapture(e.pointerId);
        document.body.classList.add("resizing");
        const move = (m: PointerEvent) => {
          const delta = edge === "right" ? m.clientX - startX : startX - m.clientX;
          onChange(Math.round(Math.min(max, Math.max(min, width + delta))));
        };
        const up = () => {
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", up);
          el.removeEventListener("pointercancel", up);
          document.body.classList.remove("resizing");
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", up);
        el.addEventListener("pointercancel", up);
      }}
    />
  );
}
