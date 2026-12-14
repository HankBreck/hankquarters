import { type ComponentType, type ReactNode, useEffect, useMemo, useState } from "react";
import { CanvasIcon, DiffIcon, NotesIcon, ReviewIcon, SidebarIcon, TodayIcon } from "./components/icons.tsx";
import { Palette } from "./components/Palette.tsx";
import { onEvent, useConnected } from "./lib/api.ts";
import { runCommand, useCommands } from "./lib/commands.ts";
import { desktop, isDesktop } from "./lib/desktop.ts";
import { Canvas } from "./views/Canvas.tsx";
import { Capture } from "./views/Capture.tsx";
import { DiffBench } from "./views/DiffBench.tsx";
import { Notes } from "./views/Notes.tsx";
import { Reviews } from "./views/Reviews.tsx";
import { Today } from "./views/Today.tsx";

type ViewDef = { id: string; label: string; icon: ReactNode; section: string; Component: ComponentType };

const VIEWS: ViewDef[] = [
  { id: "today", label: "Today", icon: <TodayIcon />, section: "Workspace", Component: Today },
  { id: "notes", label: "Notes", icon: <NotesIcon />, section: "Workspace", Component: Notes },
  { id: "canvas", label: "Canvas", icon: <CanvasIcon />, section: "Workspace", Component: Canvas },
  { id: "reviews", label: "Reviews", icon: <ReviewIcon />, section: "Workspace", Component: Reviews },
  { id: "diff-bench", label: "Diff Bench", icon: <DiffIcon />, section: "Developer", Component: DiffBench },
];

function parseRoute() {
  const [id = "", query = ""] = location.hash.slice(1).split("?");
  return { id: id || VIEWS[0]!.id, popout: new URLSearchParams(query).has("popout") };
}

const go = (id: string) => (location.hash = id);

export function App() {
  const [route, setRoute] = useState(parseRoute);
  if (route.id === "capture") return <Capture />;
  return <Workspace route={route} setRoute={setRoute} />;
}

function Workspace({ route, setRoute }: { route: ReturnType<typeof parseRoute>; setRoute: (r: ReturnType<typeof parseRoute>) => void }) {
  const connected = useConnected();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(() => localStorage.getItem("hq.sidebarHidden") === "1");
  const toggleSidebar = () => setSidebarHidden((h) => !h);
  useEffect(() => localStorage.setItem("hq.sidebarHidden", sidebarHidden ? "1" : "0"), [sidebarHidden]);

  // ⌃⌘S is the Mac shortcut for showing and hiding a sidebar.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.ctrlKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        toggleSidebar();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  // Views stay mounted after their first visit, so switching back is instant and keeps scroll and selection.
  const [visited, setVisited] = useState(() => new Set([route.id]));
  const active = VIEWS.find((v) => v.id === route.id) ?? VIEWS[0]!;

  useEffect(() => {
    const onHash = () => {
      const next = parseRoute();
      setRoute(next);
      setVisited((v) => (v.has(next.id) ? v : new Set(v).add(next.id)));
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  // Claude's review.focus brings the reviewer to the front at what it is talking about; popouts stay put.
  useEffect(
    () =>
      route.popout
        ? undefined
        : onEvent("reviews", (event) => {
            const d = event.data as { action?: string; pr: string; walkthrough?: string; step?: string; path?: string; side?: string; line?: number; end_line?: number };
            if (d?.action !== "focus") return;
            const q = new URLSearchParams({ pr: d.pr, n: String(Date.now()) });
            if (d.walkthrough) q.set("walkthrough", d.walkthrough);
            if (d.step) q.set("step", d.step);
            if (d.path && d.line) {
              q.set("path", d.path);
              q.set("side", d.side ?? "RIGHT");
              q.set("line", String(d.line));
              q.set("end", String(d.end_line ?? d.line));
            }
            location.hash = `reviews?${q}`;
          }),
    [route.popout],
  );

  useEffect(() => {
    document.title = route.popout ? active.label : "Hankquarters";
  }, [active, route.popout]);

  useEffect(() => {
    desktop?.setViews(VIEWS.map(({ id, label }) => ({ id, label })));
    return desktop?.onCommand((command) => {
      if (command.startsWith("go:")) go(command.slice(3));
      else if (command === "palette") setPaletteOpen((open) => !open);
      else runCommand(command);
    });
  }, []);

  // In the app these keys are menu accelerators; in a browser the page handles them itself.
  useEffect(() => {
    if (isDesktop) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey) return;
      if (e.key === "k") setPaletteOpen((open) => !open);
      else if (/^[1-9]$/.test(e.key) && VIEWS[Number(e.key) - 1]) go(VIEWS[Number(e.key) - 1]!.id);
      else return;
      e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  useCommands([{ id: "toggle-sidebar", title: "Show or Hide Sidebar", group: "View", shortcut: "⌃⌘S", run: toggleSidebar }], []);

  useCommands(
    VIEWS.flatMap((v, i) => [
      { id: `go:${v.id}`, title: `Go to ${v.label}`, group: "Navigate", shortcut: i < 9 ? `⌘${i + 1}` : undefined, run: () => go(v.id) },
      ...(isDesktop
        ? [{ id: `popout:${v.id}`, title: `Open ${v.label} in New Window`, group: "Window", run: () => desktop!.openWindow(v.id) }]
        : []),
    ]),
    [],
  );

  const sections = useMemo(() => [...new Set(VIEWS.map((v) => v.section))], []);

  return (
    <div className={`shell${route.popout ? " popout" : ""}${sidebarHidden && !route.popout ? " sidebar-hidden" : ""}${isDesktop ? " in-app" : ""}`}>
      {!route.popout && (
        <button className="sidebar-toggle" onClick={toggleSidebar} title={sidebarHidden ? "Show Sidebar (⌃⌘S)" : "Hide Sidebar (⌃⌘S)"}>
          <SidebarIcon />
        </button>
      )}
      {!route.popout && !sidebarHidden && (
        <nav className="sidebar">
          <div className="sidebar-drag" />
          {sections.map((section) => (
            <div key={section} className="sidebar-section">
              <div className="sidebar-heading">{section}</div>
              {VIEWS.filter((v) => v.section === section).map((v) => (
                <button
                  key={v.id}
                  className={v.id === active.id ? "sidebar-item selected" : "sidebar-item"}
                  onClick={() => go(v.id)}
                >
                  {v.icon}
                  <span>{v.label}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="sidebar-footer">
            <span className={connected ? "dot live" : "dot"} />
            {connected ? "Connected" : "Reconnecting…"}
          </div>
        </nav>
      )}
      <main className="content">
        {VIEWS.filter((v) => visited.has(v.id) || v.id === active.id).map((v) => (
          <section key={v.id} className="view" hidden={v.id !== active.id}>
            <v.Component />
          </section>
        ))}
      </main>
      {paletteOpen && <Palette onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}
