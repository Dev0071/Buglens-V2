import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "@/lib/api";
import { shortSha, timeAgo } from "@/lib/format";
import { Confidence, StatusBadge } from "@/components/StatusBadge";
import type { RcaSummary } from "@/types/rca";

export default function RcaListPage() {
  const { data, isLoading, error } = useQuery({
    queryKey: ["rcas"],
    queryFn: () => api<{ rcas: RcaSummary[] }>("/rcas"),
    refetchInterval: (q) =>
      q.state.data?.rcas.some((r) => r.status === "queued" || r.status === "running") ? 3000 : 30000,
  });

  if (isLoading) return <p className="text-sm text-zinc-500">Loading…</p>;
  if (error) return <p className="text-sm text-red-600">{(error as Error).message}</p>;

  const rcas = data?.rcas ?? [];
  if (rcas.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-zinc-300 p-8 text-center dark:border-zinc-700">
        <h2 className="font-medium">No errors investigated yet</h2>
        <p className="mt-2 text-sm text-zinc-500">
          Point a Sentry alert at <code className="rounded bg-zinc-100 px-1 dark:bg-zinc-800">/api/webhooks/sentry</code>.
          New errors show up here as they are investigated.
        </p>
      </div>
    );
  }

  return (
    <ul className="divide-y divide-zinc-200 overflow-hidden rounded-lg border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
      {rcas.map((r) => (
        <li key={r.id}>
          <Link
            to={`/rca/${r.id}`}
            className="flex flex-col gap-1 px-4 py-3 hover:bg-zinc-50 sm:flex-row sm:items-center sm:gap-4 dark:hover:bg-zinc-800/60"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-sm">{r.title}</p>
              <p className="mt-0.5 truncate text-xs text-zinc-500">
                {r.environment ?? "unknown env"} · {timeAgo(r.occurred_at)}
                {r.suspect_commit && (
                  <>
                    {" · "}suspect <span className="font-mono">{shortSha(r.suspect_commit.sha)}</span>{" "}
                    {r.suspect_commit.subject}
                  </>
                )}
                {r.status === "failed" && r.error && <> · {r.error}</>}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-3 text-xs">
              {r.verdict && <span aria-label={r.verdict === "up" ? "Marked correct" : "Marked wrong"}>{r.verdict === "up" ? "👍" : "👎"}</span>}
              {r.status === "done" && <Confidence value={r.confidence} />}
              <StatusBadge status={r.status} />
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}
