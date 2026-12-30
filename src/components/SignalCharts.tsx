import type { SignalSeries } from "@/lib/types";

const LABELS: Record<string, string> = {
  p99_latency_ms: "Latency P99",
  error_rate: "Error Rate %",
  saturation: "Saturation",
};

export function SignalCharts({ series }: { series?: SignalSeries[] }) {
  if (!series?.length) {
    return <p className="text-xs text-[#94a3b8]">Golden-signal charts render after metrics are queried.</p>;
  }
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {series.map((item) => (
        <div key={`${item.service}-${item.signal}`} className="rounded border border-[#334155] p-2">
          <div className="mb-1 text-[11px] leading-4 text-[#94a3b8]">
            <div>{LABELS[item.signal] ?? item.signal}</div>
            <div className="break-all font-mono text-[10px] text-[#cbd5e1]">{item.service}</div>
          </div>
          <div className="mb-1 font-mono text-[10px] leading-4 text-[#64748b]">Simulated Digital-Twin Telemetry</div>
          <Sparkline series={item} />
          <div className="mt-2 grid grid-cols-3 text-[10px] leading-4">
            <span className="text-[#94a3b8]">Baseline</span>
            <span className="text-center text-[#fecaca]">Incident</span>
            <span className="text-right text-[#6ee7b7]">{item.windows?.recovery ? "Recovery" : "Open"}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function Sparkline({ series }: { series: SignalSeries }) {
  const points = series.points;
  const width = 240;
  const height = 78;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const xAt = (index: number) => (index / Math.max(points.length - 1, 1)) * width;
  const yAt = (value: number) => height - 8 - ((value - min) / span) * (height - 16);
  const d = points.map((value, index) => `${index === 0 ? "M" : "L"}${xAt(index).toFixed(1)},${yAt(value).toFixed(1)}`).join(" ");
  const incident = series.windows?.incident ?? [Math.floor(points.length * 0.58), series.windows?.recovery ? Math.floor(points.length * 0.82) : points.length - 1];
  const recovery = series.windows?.recovery;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-20 w-full" role="img" aria-label={`${series.signal} baseline, incident window, and recovery`}>
      <rect x={xAt(incident[0])} y="0" width={Math.max(2, xAt(incident[1]) - xAt(incident[0]))} height={height} fill="#7f1d1d" opacity="0.28" />
      {recovery && (
        <rect x={xAt(recovery[0])} y="0" width={Math.max(2, xAt(recovery[1]) - xAt(recovery[0]))} height={height} fill="#065f46" opacity="0.28" />
      )}
      <path d={d} fill="none" stroke="#38bdf8" strokeWidth="1.8" />
    </svg>
  );
}
