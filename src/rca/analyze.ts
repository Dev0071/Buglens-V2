/**
 * The investigation itself, independent of storage: resolve the stack
 * against the deployed code, find suspect commits, brief the agent and run
 * it. Used by the worker (run-rca.ts) and the eval harness.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { SentryEventPayload } from "../types/sentry.js";
import { investigate, type AgentResult } from "./agent.js";
import {
  buildBriefing,
  codeWindow,
  CRASH_CONTEXT_LINES,
  FRAME_CONTEXT_LINES,
  type CodeWindow,
} from "./briefing.js";
import { extractFrames, isBundledPath, matchRepoPath, type Frame } from "./frames.js";
import type { Repo } from "./repo.js";
import { mapFrameWithSentry } from "./sourcemaps.js";
import { findSuspects, type StackLocation, type SuspectSearch } from "./suspects.js";
import { SeenIndex } from "./tools.js";

const MAX_FRAMES_TO_RESOLVE = 8;

export interface AnalyzeInput {
  repo: Repo;
  event: SentryEventPayload;
  deployedSha: string;
  shaSource: string;
  prevSha: string | null;
  occurredAt: Date;
  anthropic?: Anthropic;
}

export interface Preparation {
  frames: Frame[];
  crash: Frame | null;
  suspects: SuspectSearch;
  briefing: string;
}

export interface Analysis extends Preparation {
  result: AgentResult;
}

async function resolveFrames(repo: Repo, sha: string, frames: Frame[], release: string | null) {
  const files = await repo.listFiles(sha);
  let attempted = 0;
  for (const frame of frames) {
    if (!frame.inApp || attempted >= MAX_FRAMES_TO_RESOLVE) continue;
    attempted++;

    const direct = matchRepoPath(frame.rawPath, files);
    if (direct) {
      frame.repoPath = direct;
      frame.resolvedVia = "path";
      continue;
    }
    if (isBundledPath(frame.rawPath)) {
      const mapped = await mapFrameWithSentry(frame, release);
      const mappedPath = mapped ? matchRepoPath(mapped.path, files) : null;
      if (mapped && mappedPath) {
        frame.repoPath = mappedPath;
        frame.line = mapped.line;
        frame.column = mapped.column;
        frame.resolvedVia = "sourcemap";
      }
    }
  }
}

async function readWindow(
  repo: Repo,
  sha: string,
  frame: Frame,
  radius: number
): Promise<CodeWindow | null> {
  if (!frame.repoPath || frame.line === null) return null;
  try {
    return codeWindow(await repo.readFile(sha, frame.repoPath), frame.repoPath, frame.line, radius);
  } catch {
    return null;
  }
}

export async function analyze(
  input: AnalyzeInput,
  onPrepared?: (prep: Preparation) => Promise<void>
): Promise<Analysis> {
  const { repo, event, deployedSha, shaSource, prevSha, occurredAt } = input;

  const frames = extractFrames(event);
  await resolveFrames(repo, deployedSha, frames, event.release ?? null);
  const crash = frames.find((f) => f.inApp && f.repoPath && f.line !== null) ?? null;
  const resolved = frames.filter((f) => f.repoPath && f.line !== null);
  const stack: StackLocation[] = resolved.map((f) => ({ path: f.repoPath!, line: f.line! }));

  const seen = new SeenIndex();
  const crashWindow = crash
    ? await readWindow(repo, deployedSha, crash, CRASH_CONTEXT_LINES)
    : null;
  const otherWindows: CodeWindow[] = [];
  for (const f of resolved.filter((f) => f !== crash).slice(0, 2)) {
    const w = await readWindow(repo, deployedSha, f, FRAME_CONTEXT_LINES);
    if (w) otherWindows.push(w);
  }
  for (const w of [crashWindow, ...otherWindows]) {
    if (w) seen.addRange(w.path, w.start, w.end);
  }

  const suspects = await findSuspects(repo, {
    deployedSha,
    prevSha,
    errorTime: occurredAt,
    stack,
  });
  suspects.suspects.forEach((s) => seen.addCommit(s.sha));

  const briefing = buildBriefing({
    event,
    repo: repo.name,
    deployedSha,
    shaSource,
    frames,
    crash: crashWindow,
    otherFrames: otherWindows,
    suspects,
  });

  const prep: Preparation = { frames, crash, suspects, briefing };
  await onPrepared?.(prep);

  const result = await investigate({
    repo,
    deployedSha,
    seen,
    briefing,
    anthropic: input.anthropic,
  });
  return { ...prep, result };
}
