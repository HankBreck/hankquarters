import type { ReactNode } from "react";

/** The unified title bar of a view: draggable, holding the title and the view's own actions. */
export function Toolbar({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) {
  return (
    <header className="toolbar">
      <div className="toolbar-title">
        <span>{title}</span>
        {subtitle && <span className="toolbar-subtitle">{subtitle}</span>}
      </div>
      <div className="toolbar-actions">{children}</div>
    </header>
  );
}
