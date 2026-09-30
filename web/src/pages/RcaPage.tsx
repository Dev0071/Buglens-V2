import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { describeToolInput, githubFileUrl, shortSha, timeAgo } from "@/lib/format";
import { Confidence, StatusBadge } from "@/components/StatusBadge";
import type { Rca, SuspectCandidate, TranscriptEntry } from "@/types/rca";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</h2>
      <div className="mt-2">{children}</div>
    </section>
  );
}

function Diff({ text }: { text: string }) {
  return (
    <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-zinc-50 p-3 text-xs leading-5 dark:bg-zinc-950">
      {text.split("\n").map((line, i) => {
        const tone = line.startsWith("+") && !line.startsWith("+++")
          ? "text-emerald-700 dark:text-emerald-400"
          : line.startsWith("-") && !line.startsWith("---")
            ? "text-red-700 dark:text-red-400"
            : line.startsWith("@@")
              ? "text-sky-700 dark:text-sky-400"
              : "";
        return <div key={i} className={tone}>{line || " "}</div>;
      })}
    </pre>
  );
}

function SuspectCard({ rca }: { rca: Rca }) {
  const sc = rca.suspect_commit;
  if (!sc) {
    return <p className="text-sm text-zinc-500">No single commit identified.</p>;
  }
  const candidate = rca.suspect_search?.suspects.find((s) => s.sha === sc.sha);
  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <p className="text-sm">
        <a href={sc.url} target="_blank" rel="noreferrer" className="font-mono text-brand-600 hover:underline dark:text-brand-400">
          {shortSha(sc.sha)}
        </a>{" "}
        <span className="font-medium">{sc.subject}</span>
      </p>
      <p className="mt-1 text-xs text-zinc-500">
        {sc.author} · {new Date(sc.date).toLocaleDateString()}
        {sc.pr && (
          <>
            {" · "}
            <a href={sc.pr.url} target="_blank" rel="noreferrer" className="hover:underline">
              PR #{sc.pr.number}
            </a>
          </>
        )}
      </p>
      {candidate && <Diff text={candidate.diff} />}
    </div>
  );
}

function OtherCandidates({ rca }: { rca: Rca }) {
  const search = rca.suspect_search;
  if (!search) return null;
  const others: SuspectCandidate[] = search.suspects.filter((s) => s.sha !== rca.suspect_commit?.sha);
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">
        {search.candidates} commit{search.candidates === 1 ? "" : "s"} in {search.range} touched this stack
        {others.length > 0 && ` — ${others.length} other candidate${others.length === 1 ? "" : "s"}`}
      </summary>
      <ul className="mt-2 space-y-3">
        {others.map((s) => (
          <li key={s.sha}>
            <p>
              <span className="font-mono">{shortSha(s.sha)}</span> {s.subject}{" "}
              <span className="text-xs text-zinc-500">— {s.reasons.join("; ")}</span>
            </p>
            <Diff text={s.diff} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function Transcript({ entries }: { entries: TranscriptEntry[] }) {
  if (entries.length === 0) {
    return <p className="text-sm text-zinc-500">The answer came from the initial briefing; no extra lookups were needed.</p>;
  }
  return (
    <ol className="space-y-1">
      {entries.map((e, i) => (
        <li key={i}>
          <details className="rounded-md border border-zinc-200 dark:border-zinc-800">
            <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
              <span className={`font-mono text-xs ${e.isError ? "text-red-600" : "text-zinc-500"}`}>{e.tool}</span>
              <span className="truncate font-mono text-xs">{describeToolInput(e.tool, e.input)}</span>
              <span className="ml-auto shrink-0 text-xs tabular-nums text-zinc-400">{e.ms} ms</span>
            </summary>
            <pre className="max-h-96 overflow-auto border-t border-zinc-200 p-3 text-xs dark:border-zinc-800">{e.output}</pre>
          </details>
        </li>
      ))}
    </ol>
  );
}

function Feedback({ rca }: { rca: Rca }) {
  const queryClient = useQueryClient();
  const [note, setNote] = useState("");
  const [verdict, setVerdict] = useState<"up" | "down" | null>(rca.verdict);
  const send = useMutation({
    mutationFn: (v: "up" | "down") =>
      api(`/rcas/${rca.id}/feedback`, { method: "POST", body: JSON.stringify({ verdict: v, note: note || undefined }) }),
    onSuccess: (_d, v) => {
      setVerdict(v);
      queryClient.invalidateQueries({ queryKey: ["rcas"] });
    },
  });

  return (
    <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <p className="text-sm font-medium">Was this root cause right?</p>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Optional: what was the actual cause?"
        rows={2}
        className="mt-2 w-full rounded-md border border-zinc-300 bg-transparent p-2 text-sm dark:border-zinc-700"
      />
      <div className="mt-2 flex items-center gap-2">
        {(["up", "down"] as const).map((v) => (
          <button
            key={v}
            onClick={() => send.mutate(v)}
            disabled={send.isPending}
            className={`rounded-md border px-3 py-1.5 text-sm ${verdict === v ? "border-brand-500 bg-brand-50 dark:bg-brand-900/30" : "border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"}`}
          >
            {v === "up" ? "👍 Correct" : "👎 Wrong"}
          </button>
        ))}
        {send.isSuccess && <span className="text-xs text-zinc-500">Thanks — recorded.</span>}
        {send.isError && <span className="text-xs text-red-600">{(send.error as Error).message}</span>}
      </div>
    </div>
  );
}

export default function RcaPage() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const { data: rca, isLoading, error } = useQuery({
    queryKey: ["rca", id],
    queryFn: () => api<Rca>(`/rcas/${id}`),
    refetchInterval: (q) =>
      q.state.data?.status === "queued" || q.state.data?.status === "running" ? 3000 : false,
  });
  const rerun = useMutation({
    mutationFn: () => api(`/rcas/${id}/rerun`, { method: "POST" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rca", id] }),
  });

  if (isLoading) return <p className="text-sm text-zinc-500">Loading…</p>;
  if (error || !rca) return <p className="text-sm text-red-600">{(error as Error)?.message ?? "Not found"}</p>;

  const crash = rca.crash_frame;
  const pending = rca.status === "queued" || rca.status === "running";

  return (
    <article>
      <Link to="/" className="text-sm text-zinc-500 hover:underline">← All errors</Link>

      <h1 className="mt-3 break-words font-mono text-lg font-semibold">{rca.title}</h1>
      <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
        <StatusBadge status={rca.status} />
        <span>{rca.environment ?? "unknown env"}</span>
        {rca.release && <span className="font-mono">{rca.release}</span>}
        <span>{timeAgo(rca.occurred_at)}</span>
        {rca.status === "done" && <span>confidence <Confidence value={rca.confidence} /></span>}
      </p>

      {pending && (
        <p className="mt-6 rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-sky-800 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-200">
          Investigating: reading the deployed code and recent commits. This usually takes under two minutes.
        </p>
      )}

      {rca.status === "failed" && (
        <div className="mt-6 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          <p>{rca.error ?? "Investigation failed."}</p>
          <button
            onClick={() => rerun.mutate()}
            disabled={rerun.isPending}
            className="mt-3 rounded-md border border-red-300 px-3 py-1.5 text-sm hover:bg-red-100 dark:border-red-800 dark:hover:bg-red-900"
          >
            Try again
          </button>
        </div>
      )}

      {rca.status === "done" && (
        <>
          <Section title="Root cause">
            <p className="whitespace-pre-line leading-relaxed">{rca.root_cause}</p>
          </Section>

          <Section title="Likely introduced by">
            <SuspectCard rca={rca} />
            <div className="mt-2"><OtherCandidates rca={rca} /></div>
          </Section>

          <Section title="Fix">
            <p className="whitespace-pre-line leading-relaxed">{rca.fix}</p>
          </Section>

          {rca.repo && rca.deployed_sha && (
            <Section title="Evidence">
              <ul className="space-y-1 text-sm">
                {crash?.repoPath && (
                  <li>
                    <a href={githubFileUrl(rca.repo, rca.deployed_sha, crash.repoPath, crash.line)} target="_blank" rel="noreferrer" className="font-mono text-brand-600 hover:underline dark:text-brand-400">
                      {crash.repoPath}:{crash.line}
                    </a>{" "}
                    <span className="text-zinc-500">— where it crashed{crash.function ? ` (${crash.function})` : ""}</span>
                  </li>
                )}
                {rca.evidence.map((e, i) => (
                  <li key={i}>
                    <a href={githubFileUrl(rca.repo!, rca.deployed_sha!, e.file, e.line)} target="_blank" rel="noreferrer" className="font-mono text-brand-600 hover:underline dark:text-brand-400">
                      {e.file}:{e.line}
                    </a>{" "}
                    <span className="text-zinc-500">— {e.why}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-zinc-500">
                Code at <span className="font-mono">{shortSha(rca.deployed_sha)}</span> ({rca.deployed_sha_source})
              </p>
            </Section>
          )}

          <Section title="What Buglens checked">
            <Transcript entries={rca.investigation} />
          </Section>

          <div className="mt-8"><Feedback rca={rca} /></div>

          <p className="mt-4 text-xs text-zinc-400">
            {rca.reused_from
              ? "Reused from an earlier investigation of the same error in this release."
              : rca.usage && (
                  <>
                    {rca.model} · {rca.investigation.length} lookups · {rca.usage.requests} model calls
                    {rca.usage.costUsd !== null && ` · ~$${rca.usage.costUsd.toFixed(3)}`}
                  </>
                )}
          </p>
        </>
      )}
    </article>
  );
}
