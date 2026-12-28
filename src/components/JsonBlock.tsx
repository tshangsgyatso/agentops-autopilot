export function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-h-64 overflow-auto rounded border border-[#334155] bg-[#0b1220] p-3 font-mono text-[11px] leading-5 text-[#cbd5e1]">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
