"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const NAV = [
  { href: "/", label: "Command" },
  { href: "/evals", label: "Live Evals" },
  { href: "/architecture", label: "Architecture" },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-[#334155] bg-[#0b1220]/95">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-2 md:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <div className="grid h-8 w-8 shrink-0 place-items-center rounded border border-[#334155] bg-[#111827] font-mono text-xs text-[#38bdf8]">
              AO
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold tracking-wide">AgentOps Autopilot</div>
              <div className="hidden text-xs text-[#94a3b8] sm:block">SRE incident console · hosted model when configured</div>
            </div>
          </div>
          <nav className="flex items-center gap-1">
            {NAV.map((item) => {
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`rounded px-3 py-1.5 text-sm ${active ? "bg-[#1e293b] text-[#38bdf8]" : "text-[#94a3b8] hover:text-white"}`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-[1600px] px-4 py-3 md:px-6">{children}</main>
    </div>
  );
}
