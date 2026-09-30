import type { RcaStatus } from "@/types/rca";

const STYLES: Record<RcaStatus, { label: string; className: string }> = {
  queued: { label: "Queued", className: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400" },
  running: { label: "Investigating", className: "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300" },
  done: { label: "Done", className: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300" },
  failed: { label: "Failed", className: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" },
};

export function StatusBadge({ status }: { status: RcaStatus }) {
  const s = STYLES[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${s.className}`}>
      {status === "running" && (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" aria-hidden />
      )}
      {s.label}
    </span>
  );
}

export function Confidence({ value }: { value: number | null }) {
  if (value === null) return <span className="text-zinc-400">—</span>;
  const pct = Math.round(value * 100);
  const tone = pct >= 70 ? "text-emerald-600 dark:text-emerald-400" : pct >= 40 ? "text-amber-600 dark:text-amber-400" : "text-zinc-500";
  return <span className={`tabular-nums ${tone}`}>{pct}%</span>;
}
