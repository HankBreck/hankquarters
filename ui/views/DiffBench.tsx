import { useEffect, useRef, useState } from "react";
import type { Row } from "../../server/diff/rows.ts";
import { Toolbar } from "../components/Toolbar.tsx";
import { DiffViewport } from "../diff/DiffViewport.ts";

const SIZES = [5_000, 50_000, 200_000];

type Metrics = {
  rows: number;
  serverBuildMs: number;
  fetchMs: number;
  mountMs: number;
  firstPaintMs: number;
  renderedRows: number;
  domNodes: number;
  heapMb?: number;
  jumps?: { count: number; p50Ms: number; p95Ms: number; maxMs: number };
  scroll?: { fps: number; p95FrameMs: number; longFrames: number; frames: number };
};

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

function heapMb(): number | undefined {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return mem ? Math.round(mem.usedJSHeapSize / 1e6) : undefined;
}

/** Benchmark for the diff design: does a huge PR load, paint and scroll as fast as a small one? */
export function DiffBench() {
  const host = useRef<HTMLDivElement>(null);
  const viewport = useRef<DiffViewport>(undefined);
  const [metrics, setMetrics] = useState<Metrics>();
  const [busy, setBusy] = useState(false);

  useEffect(() => () => viewport.current?.destroy(), []);

  async function load(lines: number) {
    setBusy(true);
    viewport.current?.destroy();
    const t0 = performance.now();
    const res = await fetch("/api/ops/diff.synthetic", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lines }),
    });
    const { result } = (await res.json()) as { result: { rows: Row[]; buildMs: number } };
    const t1 = performance.now();
    viewport.current = new DiffViewport(host.current!, result.rows);
    void host.current!.offsetHeight;
    const mountMs = Math.round(performance.now() - t1);
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
    const t2 = performance.now();
    setMetrics({
      rows: result.rows.length,
      serverBuildMs: result.buildMs,
      fetchMs: Math.round(t1 - t0),
      mountMs,
      firstPaintMs: Math.round(t2 - t1),
      renderedRows: viewport.current.renderedRows,
      domNodes: host.current!.querySelectorAll("*").length,
      heapMb: heapMb(),
    });
    setBusy(false);
  }

  /**
   * Cost of rendering a random scroll position, including style and layout. Unlike the scroll
   * test it does not depend on animation frames, which the browser throttles in hidden windows.
   */
  function jumpTest() {
    const el = host.current!;
    const max = el.scrollHeight - el.clientHeight;
    const times: number[] = [];
    for (let i = 0; i < 300; i++) {
      const t = performance.now();
      el.scrollTop = Math.random() * max;
      viewport.current!.render();
      void el.querySelector(".diff-row")?.getBoundingClientRect();
      times.push(performance.now() - t);
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    setMetrics((m) =>
      m && {
        ...m,
        jumps: {
          count: times.length,
          p50Ms: round(percentile(times, 0.5)),
          p95Ms: round(percentile(times, 0.95)),
          maxMs: round(Math.max(...times)),
        },
      },
    );
  }

  async function scrollTest() {
    const el = host.current!;
    const max = el.scrollHeight - el.clientHeight;
    const duration = 4000;
    const frames: number[] = [];
    setBusy(true);
    await new Promise<void>((done) => {
      const start = performance.now();
      let prev = start;
      const step = (now: number) => {
        frames.push(now - prev);
        prev = now;
        const t = Math.min(1, (now - start) / duration);
        el.scrollTop = max * t;
        if (t < 1) requestAnimationFrame(step);
        else done();
      };
      requestAnimationFrame(step);
    });
    frames.shift();
    const avg = frames.reduce((a, b) => a + b, 0) / frames.length;
    setMetrics((m) =>
      m && {
        ...m,
        domNodes: el.querySelectorAll("*").length,
        heapMb: heapMb(),
        scroll: {
          fps: Math.round(1000 / avg),
          p95FrameMs: Math.round(percentile(frames, 0.95) * 10) / 10,
          longFrames: frames.filter((f) => f > 25).length,
          frames: frames.length,
        },
      },
    );
    setBusy(false);
  }

  return (
    <div className="page">
      <Toolbar title="Diff Bench" subtitle="Virtualized diff viewport">
        {SIZES.map((n) => (
          <button key={n} className="tool-button" disabled={busy} onClick={() => load(n)}>
            {n >= 1000 ? `${n / 1000}k` : n} rows
          </button>
        ))}
        <span className="toolbar-sep" />
        <button className="tool-button" disabled={busy || !metrics} onClick={jumpTest}>
          Jump test
        </button>
        <button className="tool-button" disabled={busy || !metrics} onClick={scrollTest}>
          Scroll test
        </button>
      </Toolbar>
      <div className="diff-bench">
        {metrics && (
          <pre className="metrics selectable" data-testid="metrics">
            {JSON.stringify(metrics, null, 2)}
          </pre>
        )}
        <div ref={host} className="diff-host" />
      </div>
    </div>
  );
}
