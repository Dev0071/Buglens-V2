export type RcaStatus = "queued" | "running" | "done" | "failed";

export interface SuspectCommit {
  sha: string;
  author: string;
  date: string;
  subject: string;
  url: string;
  pr: { number: number; title: string; url: string } | null;
}

export interface RcaSummary {
  id: string;
  status: RcaStatus;
  title: string;
  environment: string | null;
  release: string | null;
  occurred_at: string;
  created_at: string;
  confidence: number | null;
  suspect_commit: SuspectCommit | null;
  error: string | null;
  reused: boolean;
  verdict: "up" | "down" | null;
}

export interface TranscriptEntry {
  tool: string;
  input: Record<string, unknown>;
  output: string;
  isError: boolean;
  ms: number;
}

export interface SuspectCandidate {
  sha: string;
  author: string;
  date: string;
  subject: string;
  score: number;
  reasons: string[];
  diff: string;
}

export interface Rca extends Omit<RcaSummary, "reused"> {
  level: string | null;
  sentry_event_id: string;
  repo: string | null;
  deployed_sha: string | null;
  deployed_sha_source: string | null;
  crash_frame: { repoPath?: string; line?: number; function?: string | null } | null;
  suspect_search: {
    mode: "deploy_range" | "time_window";
    range: string;
    candidates: number;
    suspects: SuspectCandidate[];
  } | null;
  root_cause: string | null;
  fix: string | null;
  evidence: Array<{ file: string; line: number; why: string }>;
  investigation: TranscriptEntry[];
  model: string | null;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    requests: number;
    costUsd: number | null;
  } | null;
  reused_from: string | null;
  completed_at: string | null;
}
