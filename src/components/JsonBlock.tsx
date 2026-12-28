export function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-h-64 overflow-auto rounded-lg bg-[#08111b] p-3 font-mono text-[11px] leading-5 text-[#c5d5e6]">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
