import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';

/**
 * Small dependency-free SVG line chart: one y-axis, recessive grid, 2px lines, null values
 * break the line (no invented data), a crosshair + tooltip on hover, a legend for two or
 * more series plus direct end labels, and a data table for screen readers and checking.
 */

export interface ChartPoint {
  timestamp: number; // unix seconds
  value: number | null;
}

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  points: ChartPoint[];
}

interface LineChartProps {
  title: string;
  series: ChartSeries[];
  formatValue: (v: number) => string;
  /** Fixed y maximum (for example 1 for ratios); otherwise derived from the data. */
  yMax?: number;
  /** Time window to draw, unix seconds; defaults to the data's own extent. */
  xDomain?: [number, number];
  /** Sample spacing: points further apart than this are a gap and the line breaks there. */
  stepSeconds?: number;
  height?: number;
}

const MARGIN = { top: 12, right: 56, bottom: 28, left: 56 };

function useWidth<T extends HTMLElement>(): [React.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  // Measure before the first paint, then follow resizes.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const initial = Math.floor(el.getBoundingClientRect().width);
    if (initial > 0) setWidth(initial);
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0].contentRect.width);
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (m * exp >= v) return m * exp;
  }
  return 10 * exp;
}

function formatTime(ts: number, spanSeconds: number): string {
  const d = new Date(ts * 1000);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return spanSeconds > 12 * 3600 ? `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}` : hm;
}

export function LineChart({
  title,
  series,
  formatValue,
  yMax,
  xDomain,
  stepSeconds,
  height = 200,
}: LineChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const timestamps = useMemo(() => {
    const set = new Set<number>();
    for (const s of series) for (const p of s.points) set.add(p.timestamp);
    return [...set].sort((a, b) => a - b);
  }, [series]);

  const innerW = Math.max(10, width - MARGIN.left - MARGIN.right);
  const innerH = height - MARGIN.top - MARGIN.bottom;
  const t0 = xDomain?.[0] ?? timestamps[0] ?? 0;
  const t1 = xDomain?.[1] ?? timestamps[timestamps.length - 1] ?? 1;
  const span = Math.max(1, t1 - t0);
  const dataMax = Math.max(0, ...series.flatMap((s) => s.points.map((p) => p.value ?? 0)));
  const top = yMax ?? niceMax(dataMax);
  const x = (t: number) => MARGIN.left + ((t - t0) / span) * innerW;
  const y = (v: number) => MARGIN.top + innerH - (Math.min(v, top) / top) * innerH;

  const paths = series.map((s) => {
    let d = '';
    let pen = false;
    let prevTs: number | null = null;
    for (const p of s.points) {
      // Prometheus omits timestamps with no data: never draw a line across such a gap.
      const gap =
        stepSeconds !== undefined && prevTs !== null && p.timestamp - prevTs > stepSeconds * 1.5;
      prevTs = p.timestamp;
      if (p.value === null || gap) pen = false;
      if (p.value === null) continue;
      d += `${pen ? 'L' : 'M'}${x(p.timestamp).toFixed(1)},${y(p.value).toFixed(1)}`;
      pen = true;
    }
    return d;
  });

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  const xTickCount = Math.max(2, Math.min(6, Math.floor(innerW / 110)));
  const xTicks =
    t1 > t0
      ? Array.from({ length: xTickCount }, (_, i) => t0 + (span * i) / (xTickCount - 1))
      : timestamps;

  const lastValue = (s: ChartSeries) => {
    for (let i = s.points.length - 1; i >= 0; i--) {
      if (s.points[i].value !== null) return s.points[i];
    }
    return null;
  };

  const LABEL_GAP = 12;
  const endLabels = series
    .map((s) => {
      const last = lastValue(s);
      if (!last || last.value === null) return null;
      return {
        key: s.key,
        x: x(last.timestamp),
        y: y(last.value),
        text: series.length >= 2 ? s.label : formatValue(last.value),
      };
    })
    .filter((l): l is { key: string; x: number; y: number; text: string } => l !== null)
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < endLabels.length; i++) {
    if (endLabels[i].y - endLabels[i - 1].y < LABEL_GAP) {
      endLabels[i].y = endLabels[i - 1].y + LABEL_GAP;
    }
  }
  // Keep the stack inside the plot: shift it up if it runs past the bottom.
  const overflow = endLabels.length ? endLabels[endLabels.length - 1].y - (MARGIN.top + innerH) : 0;
  if (overflow > 0) for (const l of endLabels) l.y -= overflow;

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    if (timestamps.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const t = t0 + ((e.clientX - rect.left) / rect.width) * span;
    if (
      t < timestamps[0] - (stepSeconds ?? 0) ||
      t > timestamps[timestamps.length - 1] + (stepSeconds ?? 0)
    ) {
      setHoverIndex(null);
      return;
    }
    let best = 0;
    for (let i = 1; i < timestamps.length; i++) {
      if (Math.abs(timestamps[i] - t) < Math.abs(timestamps[best] - t)) best = i;
    }
    setHoverIndex(best);
  };

  const hoverTs = hoverIndex !== null ? timestamps[hoverIndex] : null;
  const showLegend = series.length >= 2;

  return (
    <figure className="space-y-2" aria-label={title}>
      {showLegend && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-300">
          {series.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span className="h-0.5 w-4 rounded" style={{ backgroundColor: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
      )}
      <div ref={ref} className="relative w-full overflow-hidden" style={{ height }}>
        {width > 0 && (
          <svg width={width} height={height} role="img" aria-label={`${title} chart`}>
            {yTicks.map((v) => (
              <g key={v}>
                <line
                  x1={MARGIN.left}
                  x2={MARGIN.left + innerW}
                  y1={y(v)}
                  y2={y(v)}
                  stroke="#1e293b"
                  strokeWidth={1}
                />
                <text
                  x={MARGIN.left - 8}
                  y={y(v)}
                  dy="0.32em"
                  textAnchor="end"
                  className="fill-slate-500"
                  fontSize={10}
                >
                  {formatValue(v)}
                </text>
              </g>
            ))}
            {xTicks.map((t) => (
              <text
                key={t}
                x={x(t)}
                y={height - 8}
                textAnchor="middle"
                className="fill-slate-500"
                fontSize={10}
              >
                {formatTime(t, span)}
              </text>
            ))}
            {series.map((s, i) => (
              <path
                key={s.key}
                d={paths[i]}
                fill="none"
                stroke={s.color}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}
            {series.map((s) =>
              s.points.map((p, i) => {
                if (p.value === null) return null;
                const near = (q: ChartPoint | undefined) =>
                  q !== undefined &&
                  q.value !== null &&
                  (stepSeconds === undefined ||
                    Math.abs(q.timestamp - p.timestamp) <= stepSeconds * 1.5);
                if (near(s.points[i - 1]) || near(s.points[i + 1])) return null;
                return (
                  <circle
                    key={`${s.key}-${p.timestamp}`}
                    cx={x(p.timestamp)}
                    cy={y(p.value)}
                    r={2.5}
                    fill={s.color}
                  />
                );
              })
            )}
            {/* Direct end labels (at most four series), spaced so they never overlap */}
            {series.length <= 4 &&
              endLabels.map((l) => (
                <text
                  key={l.key}
                  x={l.x + 6}
                  y={l.y}
                  dy="0.32em"
                  className="fill-slate-300"
                  fontSize={10}
                >
                  {l.text}
                </text>
              ))}
            {hoverTs !== null && (
              <g pointerEvents="none">
                <line
                  x1={x(hoverTs)}
                  x2={x(hoverTs)}
                  y1={MARGIN.top}
                  y2={MARGIN.top + innerH}
                  stroke="#64748b"
                  strokeWidth={1}
                />
                {series.map((s) => {
                  const p = s.points.find((pt) => pt.timestamp === hoverTs);
                  if (!p || p.value === null) return null;
                  return (
                    <circle
                      key={s.key}
                      cx={x(hoverTs)}
                      cy={y(p.value)}
                      r={4}
                      fill={s.color}
                      stroke="#0f172a"
                      strokeWidth={2}
                    />
                  );
                })}
              </g>
            )}
            <rect
              x={MARGIN.left}
              y={MARGIN.top}
              width={innerW}
              height={innerH}
              fill="transparent"
              onMouseMove={onMove}
              onMouseLeave={() => setHoverIndex(null)}
            />
          </svg>
        )}
        {hoverTs !== null && width > 0 && (
          <div
            className="pointer-events-none absolute top-2 z-10 rounded-md border border-slate-700 bg-slate-950/95 px-3 py-2 text-xs shadow-lg"
            style={
              x(hoverTs) > width / 2
                ? { right: width - x(hoverTs) + 12 }
                : { left: x(hoverTs) + 12 }
            }
          >
            <div className="mb-1 font-mono text-slate-400">
              {new Date(hoverTs * 1000).toLocaleString()}
            </div>
            {series.map((s) => {
              const p = s.points.find((pt) => pt.timestamp === hoverTs);
              return (
                <div key={s.key} className="flex items-center gap-2 text-slate-200">
                  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} />
                  <span className="text-slate-400">{s.label}</span>
                  <span className="ml-auto font-mono">
                    {p && p.value !== null ? formatValue(p.value) : 'no data'}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      <details className="text-xs text-slate-400">
        <summary className="cursor-pointer select-none hover:text-slate-200">
          View data table
        </summary>
        <div className="mt-2 max-h-56 overflow-auto rounded border border-slate-800">
          <table className="w-full text-left font-mono">
            <caption className="sr-only">{title}</caption>
            <thead className="sticky top-0 bg-slate-900 text-slate-400">
              <tr>
                <th className="px-2 py-1 font-medium">Time</th>
                {series.map((s) => (
                  <th key={s.key} className="px-2 py-1 font-medium">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {timestamps.map((t) => (
                <tr key={t} className="border-t border-slate-800 text-slate-300">
                  <td className="px-2 py-1">{new Date(t * 1000).toLocaleTimeString()}</td>
                  {series.map((s) => {
                    const p = s.points.find((pt) => pt.timestamp === t);
                    return (
                      <td key={s.key} className="px-2 py-1">
                        {p && p.value !== null ? formatValue(p.value) : '—'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
