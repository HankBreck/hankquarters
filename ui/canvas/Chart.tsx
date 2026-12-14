import { useLayoutEffect, useRef, useState } from "react";
import type { Block } from "../../server/canvas/blocks.ts";

type ChartBlock = Extract<Block, { type: "chart" }>;

const HEIGHT = 240;
const PAD = { top: 12, right: 16, bottom: 28, left: 48 };
const BAR_MAX = 24;
const GAP = 2;

/** Rounded steps for the value axis, always including zero so bars share a baseline. */
function ticks(min: number, max: number): number[] {
  const lo = Math.min(0, min);
  const hi = Math.max(0, max) || 1;
  const raw = (hi - lo) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.999; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

const fmt = (v: number) => (Math.abs(v) >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : Math.abs(v) >= 1e4 ? `${+(v / 1e3).toFixed(1)}k` : `${+v.toFixed(2)}`);

/** A bar with 4px rounded corners at its data end and square at the baseline. */
function barPath(x: number, w: number, y0: number, y1: number): string {
  const up = y1 < y0;
  const h = Math.abs(y1 - y0);
  const r = Math.min(4, w / 2, h);
  const top = up ? y1 : y0;
  const bottom = up ? y0 : y1;
  return up
    ? `M${x},${bottom}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${bottom}Z`
    : `M${x},${top}V${bottom - r}Q${x},${bottom} ${x + r},${bottom}H${x + w - r}Q${x + w},${bottom} ${x + w},${bottom - r}V${top}Z`;
}

export function Chart({ block }: { block: ChartBlock }) {
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number>();

  useLayoutEffect(() => {
    const el = host.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const values = block.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const axis = ticks(Math.min(...values, 0), Math.max(...values, 0));
  const lo = axis[0]!;
  const hi = axis.at(-1)!;
  const plotW = Math.max(width - PAD.left - PAD.right, 50);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const y = (v: number) => PAD.top + plotH - ((v - lo) / (hi - lo)) * plotH;
  const band = plotW / block.x.length;
  const xCenter = (i: number) => PAD.left + band * (i + 0.5);
  const labelEvery = Math.max(1, Math.ceil(block.x.length / Math.max(1, Math.floor(plotW / 70))));

  const n = block.series.length;
  const barW = Math.max(2, Math.min(BAR_MAX, (band * 0.8 - GAP * (n - 1)) / n));
  const groupW = barW * n + GAP * (n - 1);

  function onMove(e: React.MouseEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - rect.left - PAD.left) / band);
    setHover(i >= 0 && i < block.x.length ? i : undefined);
  }

  const tipLeft = hover === undefined ? 0 : Math.min(Math.max(xCenter(hover) + 12, 0), width - 180);

  return (
    <div className="chart" ref={host}>
      {n > 1 && (
        <div className="chart-legend">
          {block.series.map((s, i) => (
            <span key={s.name}>
              <i style={{ background: `var(--series-${i + 1})` }} className={block.kind === "line" ? "line" : undefined} />
              {s.name}
            </span>
          ))}
        </div>
      )}
      <svg width={width} height={HEIGHT} onMouseMove={onMove} onMouseLeave={() => setHover(undefined)} role="img" aria-label={block.title ?? "chart"}>
        {axis.map((t) => (
          <g key={t}>
            <line x1={PAD.left} x2={PAD.left + plotW} y1={y(t)} y2={y(t)} className={t === 0 ? "chart-baseline" : "chart-grid"} />
            <text x={PAD.left - 8} y={y(t)} className="chart-tick" textAnchor="end" dominantBaseline="middle">
              {fmt(t)}
            </text>
          </g>
        ))}
        {block.x.map((label, i) =>
          i % labelEvery === 0 ? (
            <text key={i} x={xCenter(i)} y={HEIGHT - 8} className="chart-tick" textAnchor="middle">
              {String(label)}
            </text>
          ) : null,
        )}
        {hover !== undefined && block.kind === "bar" && (
          <rect x={PAD.left + band * hover} y={PAD.top} width={band} height={plotH} className="chart-hover-band" />
        )}
        {hover !== undefined && block.kind === "line" && (
          <line x1={xCenter(hover)} x2={xCenter(hover)} y1={PAD.top} y2={PAD.top + plotH} className="chart-crosshair" />
        )}
        {block.kind === "bar"
          ? block.series.map((s, si) =>
              s.values.map((v, i) =>
                v === null || i >= block.x.length ? null : (
                  <path
                    key={`${si}-${i}`}
                    d={barPath(xCenter(i) - groupW / 2 + si * (barW + GAP), barW, y(0), y(v))}
                    fill={`var(--series-${si + 1})`}
                  />
                ),
              ),
            )
          : block.series.map((s, si) => {
              let d = "";
              s.values.forEach((v, i) => {
                if (v === null || i >= block.x.length) return;
                d += `${d && s.values[i - 1] !== null ? "L" : "M"}${xCenter(i)},${y(v)}`;
              });
              return <path key={si} d={d} fill="none" stroke={`var(--series-${si + 1})`} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />;
            })}
        {hover !== undefined &&
          block.kind === "line" &&
          block.series.map((s, si) =>
            s.values[hover] == null ? null : (
              <circle key={si} cx={xCenter(hover)} cy={y(s.values[hover]!)} r={4} fill={`var(--series-${si + 1})`} className="chart-marker" />
            ),
          )}
      </svg>
      {hover !== undefined && (
        <div className="chart-tip" style={{ left: tipLeft }}>
          <div className="chart-tip-x">{String(block.x[hover])}</div>
          {block.series.map((s, si) => (
            <div key={s.name} className="chart-tip-row">
              <i style={{ background: `var(--series-${si + 1})` }} />
              <span>{s.name}</span>
              <b>
                {s.values[hover] == null ? "–" : s.values[hover]!.toLocaleString()}
                {block.unit && s.values[hover] != null ? ` ${block.unit}` : ""}
              </b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The same data as a table: the chart's accessible view. */
export function chartTable(block: ChartBlock) {
  return {
    columns: ["", ...block.series.map((s) => (block.unit ? `${s.name} (${block.unit})` : s.name))],
    rows: block.x.map((x, i) => [x, ...block.series.map((s) => s.values[i] ?? null)]),
  };
}
