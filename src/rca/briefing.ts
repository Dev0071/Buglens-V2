/**
 * The first message the agent sees: the error, the code at the crash site,
 * the other in-app frames and the suspect commits. Built from data that is
 * cheap to gather deterministically, so the agent spends its tool budget on
 * checking hypotheses rather than on finding the crash site.
 */

import type { SentryEventPayload } from "../types/sentry.js";
import { primaryException, type Frame } from "./frames.js";
import type { SuspectSearch } from "./suspects.js";

export const CRASH_CONTEXT_LINES = 40;
export const FRAME_CONTEXT_LINES = 15;
const MAX_BREADCRUMBS = 10;

export interface ResolvedFrame extends Frame {
  repoPath: string;
  line: number;
}

export interface CodeWindow {
  path: string;
  start: number;
  end: number;
  focusLine: number;
  text: string;
}

/** Numbered lines with a `>` marker on the focus line. */
export function codeWindow(
  content: string,
  path: string,
  focusLine: number,
  radius: number
): CodeWindow {
  const lines = content.split("\n");
  const start = Math.max(1, focusLine - radius);
  const end = Math.min(lines.length, focusLine + radius);
  const width = String(end).length;
  const out: string[] = [];
  for (let n = start; n <= end; n++) {
    const marker = n === focusLine ? ">" : " ";
    out.push(`${marker} ${String(n).padStart(width)} | ${lines[n - 1]}`);
  }
  return { path, start, end, focusLine, text: out.join("\n") };
}

export function errorTitle(event: SentryEventPayload): string {
  const exc = primaryException(event);
  const type = exc?.type ?? "Error";
  const value = exc?.value ?? event.message ?? "Unknown error";
  return `${type}: ${value}`.slice(0, 300);
}

function formatFrame(f: Frame, i: number): string {
  const where = f.repoPath ?? f.rawPath;
  const line = f.line !== null ? `:${f.line}` : "";
  const fn = f.function ? ` in ${f.function}` : "";
  const mapped = f.resolvedVia === "sourcemap" ? " (via source map)" : "";
  return `${f.inApp ? "*" : " "} ${i + 1}. ${where}${line}${fn}${mapped}`;
}

function formatBreadcrumbs(event: SentryEventPayload): string | null {
  const crumbs = event.breadcrumbs?.values ?? [];
  if (crumbs.length === 0) return null;
  return crumbs
    .slice(-MAX_BREADCRUMBS)
    .map((b) => {
      const ts =
        typeof b.timestamp === "number"
          ? new Date(b.timestamp * 1000).toISOString().slice(11, 19)
          : "";
      const data =
        b.data && Object.keys(b.data).length
          ? ` ${JSON.stringify(b.data).slice(0, 200)}`
          : "";
      return `${ts} [${b.category ?? b.type ?? "log"}] ${b.message ?? ""}${data}`.trim();
    })
    .join("\n");
}

export function buildBriefing(input: {
  event: SentryEventPayload;
  repo: string;
  deployedSha: string;
  shaSource: string;
  frames: Frame[];
  crash: CodeWindow | null;
  otherFrames: CodeWindow[];
  suspects: SuspectSearch;
}): string {
  const { event, repo, deployedSha, shaSource, frames, crash, otherFrames, suspects } = input;
  const sections: string[] = [];

  sections.push(
    [
      "## Error",
      errorTitle(event),
      `Environment: ${event.environment ?? "unknown"} | Release: ${event.release ?? "none"} | Level: ${event.level ?? "error"}`,
      `Code: ${repo} at ${deployedSha} (deployed commit, ${shaSource})`,
    ].join("\n")
  );

  sections.push(
    [
      "## Stack trace (newest first; * = in-app)",
      ...frames.slice(0, 25).map(formatFrame),
    ].join("\n")
  );

  if (crash) {
    sections.push(
      `## Crash site: ${crash.path} (lines ${crash.start}-${crash.end}, crash at ${crash.focusLine})\n${crash.text}`
    );
  } else {
    sections.push(
      "## Crash site\nThe crashing frame could not be matched to a file in the repository. Use grep to find the code."
    );
  }

  for (const w of otherFrames) {
    sections.push(`## Caller: ${w.path} (lines ${w.start}-${w.end})\n${w.text}`);
  }

  const crumbs = formatBreadcrumbs(event);
  if (crumbs) sections.push(`## Breadcrumbs (oldest to newest)\n${crumbs}`);

  const req = event.request;
  if (req?.url) {
    sections.push(`## Request\n${req.method ?? "GET"} ${req.url}`);
  }

  if (suspects.suspects.length === 0) {
    sections.push(
      `## Suspect commits\nNo commits in ${suspects.range} touched the files in this stack trace.`
    );
  } else {
    const list = suspects.suspects.map(
      (s, i) =>
        `### ${i + 1}. ${s.sha.slice(0, 12)} — ${s.subject}\n${s.author}, ${s.date.slice(0, 10)}. Why suspected: ${s.reasons.join("; ")}\n\`\`\`diff\n${s.diff.trim()}\n\`\`\``
    );
    sections.push(
      `## Suspect commits (${suspects.candidates} commits in ${suspects.range} touched these files; top ${suspects.suspects.length} by blame overlap)\n\n${list.join("\n\n")}`
    );
  }

  return sections.join("\n\n");
}
