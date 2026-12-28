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
      <header className="sticky top-0 z-20 border-b border-[#1d3148] bg-[#071018]/90 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-[#1a6f64] bg-[#0d2422] font-mono text-sm text-[#3ee0c5]">
              AO
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold tracking-wide">AgentOps Autopilot</div>
              <div className="hidden text-xs text-[#8aa0b8] sm:block">Multi-agent incident response · Built-in Engine by default</div>
            </div>
          </div>
          <nav className="flex items-center gap-1">
            {NAV.map((item) => {
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`rounded-full px-3 py-1.5 text-sm ${
                    active ? "bg-[#14352f] text-[#3ee0c5]" : "text-[#8aa0b8] hover:text-white"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-[1600px] px-4 py-4 md:px-6">{children}</main>
    </div>
  );
}
