import type { TopologyView } from "@/lib/types";

export function TopologyGraph({ view }: { view?: TopologyView }) {
  if (!view?.nodes.length) {
    return <p className="text-xs text-[#94a3b8]">Topology appears after the first tool reads.</p>;
  }
  const width = 920;
  const height = 320;
  const rootName = view.rootService ?? view.nodes[0]?.service;
  const root = view.nodes.find((node) => node.service === rootName) ?? view.nodes[0]!;
  const callers = view.nodes.filter((node) => node.service !== root.service && node.dependsOn.includes(root.service));
  const dependencies = view.nodes.filter((node) => node.service !== root.service && root.dependsOn.includes(node.service));
  const others = view.nodes.filter((node) => node.service !== root.service && !callers.includes(node) && !dependencies.includes(node));

  const positions = [
    { ...root, x: 460, y: 156, label: "below" as const },
    ...placeColumn(callers, 250, 156),
    ...placeColumn(dependencies, 690, 156),
    ...placeColumn(others, 460, 250),
  ];
  const byName = new Map(positions.map((node) => [node.service, node]));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-[320px] w-full" role="img" aria-label="Service topology">
      <defs>
        <marker id="dep-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M0,0 L8,4 L0,8 Z" fill="#94a3b8" />
        </marker>
        <marker id="dep-arrow-hot" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M0,0 L8,4 L0,8 Z" fill="#f59e0b" />
        </marker>
      </defs>
      {view.edges.map((edge) => {
        const from = byName.get(edge.from);
        const to = byName.get(edge.to);
        if (!from || !to) return null;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const len = Math.hypot(dx, dy) || 1;
        const shrink = 26;
        return (
          <line
            key={`${edge.from}-${edge.to}`}
            x1={from.x + (dx / len) * shrink}
            y1={from.y + (dy / len) * shrink}
            x2={to.x - (dx / len) * shrink}
            y2={to.y - (dy / len) * shrink}
            stroke={edge.propagating ? "#f59e0b" : "#475569"}
            strokeWidth={edge.propagating ? 2.5 : 1.5}
            markerEnd={edge.propagating ? "url(#dep-arrow-hot)" : "url(#dep-arrow)"}
          />
        );
      })}
      {positions.map((node) => {
        const labelY = node.label === "below" ? node.y + 40 : node.y - 30;
        return (
          <g key={node.service}>
            <circle
              cx={node.x}
              cy={node.y}
              r={20}
              fill={node.healthy === false ? "#7f1d1d" : node.rootCause ? "#0c4a6e" : "#064e3b"}
              stroke={node.rootCause ? "#38bdf8" : "#334155"}
            />
            <text
              x={node.x}
              y={labelY}
              textAnchor="middle"
              fill="#e2e8f0"
              fontSize="12"
              fontFamily="ui-monospace, monospace"
            >
              {node.service}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function placeColumn<T extends { service: string }>(
  nodes: T[],
  x: number,
  centerY: number,
): Array<T & { x: number; y: number; label: "above" }> {
  if (nodes.length === 0) return [];
  const gap = 118;
  const start = centerY - ((nodes.length - 1) * gap) / 2;
  return nodes.map((node, index) => ({ ...node, x, y: start + index * gap, label: "above" as const }));
}
