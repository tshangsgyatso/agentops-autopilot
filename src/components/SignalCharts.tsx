import type { SignalSeries } from "@/lib/types";

const LABELS: Record<string, string> = {
  p99_latency_ms: "Latency P99",
  error_rate: "Error Rate %",
  saturation: "Saturation / DB connections",
};

export function SignalCharts({ series }: { series?: SignalSeries[] }) {
  if (!series?.length) {
    return <p className="text-xs text-[#94a3b8]">Golden-signal charts render after metrics are queried.</p>;
  }
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {series.map((item) => (
        <div key={`${item.service}-${item.signal}`} className="rounded border border-[#334155] p-2">
          <div className="mb-1 flex items-center justify-between text-[11px] text-[#94a3b8]">
            <span>{LABELS[item.signal] ?? item.signal}</span>
            <span className="font-mono">{item.service}</span>
          </div>
          <Sparkline series={item} />
          <div className="mt-1 font-mono text-[10px] text-[#64748b]">Simulated Digital-Twin Telemetry</div>
        </div>
      ))}
    </div>
  );
}

function Sparkline({ series }: { series: SignalSeries }) {
  const points = series.points;
  const width = 240;
  const height = 92;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const xAt = (index: number) => (index / Math.max(points.length - 1, 1)) * width;
  const yAt = (value: number) => height - 16 - ((value - min) / span) * (height - 28);
  const d = points.map((value, index) => `${index === 0 ? "M" : "L"}${xAt(index).toFixed(1)},${yAt(value).toFixed(1)}`).join(" ");
  const incident = series.windows?.incident ?? [Math.floor(points.length * 0.58), series.windows?.recovery ? Math.floor(points.length * 0.82) : points.length - 1];
  const recovery = series.windows?.recovery;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-24 w-full" role="img" aria-label={`${series.signal} baseline, incident window, and recovery`}>
      <rect x={xAt(incident[0])} y="0" width={Math.max(2, xAt(incident[1]) - xAt(incident[0]))} height={height - 14} fill="#7f1d1d" opacity="0.28" />
      {recovery && (
        <rect x={xAt(recovery[0])} y="0" width={Math.max(2, xAt(recovery[1]) - xAt(recovery[0]))} height={height - 14} fill="#065f46" opacity="0.28" />
      )}
      <path d={d} fill="none" stroke="#38bdf8" strokeWidth="1.8" />
      <text x="4" y={height - 3} textAnchor="start" fill="#94a3b8" fontSize="10">Baseline</text>
      <text x={width / 2} y={height - 3} textAnchor="middle" fill="#fecaca" fontSize="10">Incident</text>
      <text x={width - 4} y={height - 3} textAnchor="end" fill="#6ee7b7" fontSize="10">
        {recovery ? "Recovery" : "Open"}
      </text>
    </svg>
  );
}
