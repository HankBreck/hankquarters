import { useEffect, useState } from "react";
import { useConnected } from "./lib/api.ts";
import { DiffBench } from "./views/DiffBench.tsx";
import { Today } from "./views/Today.tsx";

const VIEWS = [
  { id: "today", label: "Today", Component: Today },
  { id: "diff-bench", label: "Diff bench", Component: DiffBench },
] as const;

function currentRoute() {
  const id = location.hash.slice(1);
  return VIEWS.find((v) => v.id === id) ?? VIEWS[0];
}

export function App() {
  const [route, setRoute] = useState(currentRoute);
  const connected = useConnected();

  useEffect(() => {
    const onHash = () => setRoute(currentRoute());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  return (
    <div className="shell">
      <nav className="sidebar">
        <div className="brand">hankquarters</div>
        {VIEWS.map((v) => (
          <a key={v.id} href={`#${v.id}`} className={v.id === route.id ? "active" : ""}>
            {v.label}
          </a>
        ))}
        <div className="status" title={connected ? "Live" : "Reconnecting"}>
          <span className={connected ? "dot live" : "dot"} />
          {connected ? "live" : "reconnecting…"}
        </div>
      </nav>
      <main className="content">
        <route.Component />
      </main>
    </div>
  );
}
