/**
 * RCA eval harness.
 *
 *   npm run eval                          # synthetic scenarios, full agent + grading
 *   npm run eval -- --dry                 # deterministic stages only, no API calls
 *   npm run eval -- --real                # verified real cases in eval/cases/
 *   npm run eval -- --real --candidates   # also unreviewed candidates (not for the gate)
 *   npm run eval -- --case <name-or-id>
 *
 * Every case goes through the same analyze() the worker uses. Results are
 * appended to eval/RESULTS.md.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused@localhost/unused";
process.env.BUGLENS_ADMIN_TOKEN ??= "eval-token-not-used-0000";
process.env.LOG_LEVEL ??= "error";

const { SCENARIOS } = await import("../eval/scenarios.js");
const { loadCases } = await import("../eval/real-case.js");
const { analyze } = await import("../src/rca/analyze.js");
const { extractFrames, matchRepoPath } = await import("../src/rca/frames.js");
const { findSuspects, commitDiff } = await import("../src/rca/suspects.js");
const { Repo, openRepo } = await import("../src/rca/repo.js");
const { config } = await import("../src/utils/config.js");
const { default: Anthropic } = await import("@anthropic-ai/sdk");

type Scenario = (typeof SCENARIOS)[number];
type RealCase = ReturnType<typeof loadCases>[number];
type RepoT = InstanceType<typeof Repo>;

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const real = args.includes("--real");
const includeCandidates = args.includes("--candidates");
const only = args.includes("--case") ? args[args.indexOf("--case") + 1] : null;

const SYNTHETIC_ERROR_TIME = new Date("2026-09-20T12:00:00Z");
const WORK_DIR = path.resolve("eval/.work");

/** What every case provides, synthetic or real. */
interface EvalCase {
  name: string;
  repo: RepoT;
  event: Record<string, unknown>;
  deployedSha: string;
  shaSource: string;
  prevSha: string | null;
  occurredAt: Date;
  crashFile: string;
  /** Commits that introduced the bug; empty when unknown. */
  culprits: string[];
  /** Suspect ranking is only scored when the culprit shipped in the deploy range. */
  regression: boolean;
  acceptNoSuspect: boolean;
  /** What the grader compares the answer to. */
  groundTruth: string;
  /** Files the real fix changed (real cases only). */
  fixFiles: string[] | null;
}

// ------------------------------------------------------- synthetic cases

function buildScenario(s: Scenario): EvalCase {
  const dir = path.join(WORK_DIR, s.name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const git = (a: string[], env: NodeJS.ProcessEnv = {}) =>
    execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }).trim();

  git(["init", "-q", "-b", "main"]);
  git(["config", "commit.gpgsign", "false"]);

  let culprit: string | null = null;
  let previousDeploy: string | null = null;
  let deployed = "";
  for (const step of s.steps) {
    for (const [file, content] of Object.entries(step.files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content);
    }
    git(["add", "-A"]);
    const date = new Date(SYNTHETIC_ERROR_TIME.getTime() - step.daysBeforeError * 86_400_000).toISOString();
    const [, name, email] = (step.author ?? "Dev <dev@example.com>").match(/^(.*) <(.*)>$/)!;
    git(["commit", "-q", "-m", step.message], {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
    deployed = git(["rev-parse", "HEAD"]);
    if (step.tag === "culprit") culprit = deployed;
    if (step.tag === "previousDeploy") previousDeploy = deployed;
  }

  const frames = s.stack.map((entry) => {
    const content = git(["show", `HEAD:${entry.file}`]);
    const idx = content.split("\n").findIndex((l) => l.includes(entry.marker));
    if (idx < 0) throw new Error(`${s.name}: marker not found in ${entry.file}: ${entry.marker}`);
    return {
      filename: `${s.pathPrefix}${entry.file}`,
      abs_path: `${s.pathPrefix}${entry.file}`,
      lineno: idx + 1,
      colno: 1,
      function: entry.function,
      in_app: entry.inApp ?? true,
    };
  });

  return {
    name: s.name,
    repo: new Repo(`eval/${s.name}`, dir),
    event: {
      event_id: `eval-${s.name}`,
      timestamp: SYNTHETIC_ERROR_TIME.getTime() / 1000,
      environment: "production",
      level: "error",
      platform: "node",
      exception: { values: [{ type: s.error.type, value: s.error.value, stacktrace: { frames } }] },
    },
    deployedSha: deployed,
    shaSource: s.deployTracking ? "from deploy tracking" : "from release",
    prevSha: s.deployTracking ? previousDeploy : null,
    occurredAt: SYNTHETIC_ERROR_TIME,
    crashFile: s.expected.crashFile,
    culprits: culprit && s.expected.acceptableSuspects.includes("culprit") ? [culprit] : [],
    regression: s.expected.acceptableSuspects.includes("culprit") && !s.expected.acceptableSuspects.includes(null),
    acceptNoSuspect: s.expected.acceptableSuspects.includes(null),
    groundTruth: s.expected.rootCause,
    fixFiles: null,
  };
}

// ------------------------------------------------------------ real cases

async function buildReal(c: RealCase): Promise<EvalCase> {
  const repo = await openRepo(c.repo);
  const fixDiff = await commitDiff(repo, c.expected.fix_sha, undefined, 200);
  const reviewed = !c.expected.root_cause.startsWith("DRAFT");
  return {
    name: c.id,
    repo,
    event: c.event,
    deployedSha: c.deployed_sha,
    shaSource: c.deployed_sha_source,
    prevSha: c.previous_deploy_sha,
    occurredAt: new Date(c.occurred_at),
    crashFile: c.crash.file,
    culprits: c.expected.culprit_shas,
    regression: c.expected.regression === true,
    acceptNoSuspect: c.expected.accept_no_suspect,
    groundTruth: [
      reviewed ? `Root cause (from a human reviewer): ${c.expected.root_cause}` : "",
      `Issue: ${c.issue_title}`,
      `The maintainers' fix: "${c.expected.fix_title}"`,
      `Fix diff:\n${fixDiff}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    fixFiles: c.expected.fix_files,
  };
}

// --------------------------------------------------------------- grading

async function grade(
  client: InstanceType<typeof Anthropic>,
  truth: string,
  actual: string
): Promise<"correct" | "partial" | "wrong"> {
  const response = await client.messages.create({
    model: config.BUGLENS_MODEL,
    max_tokens: 2000,
    output_config: {
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: {
            verdict: { type: "string", enum: ["correct", "partial", "wrong"] },
            reason: { type: "string" },
          },
          required: ["verdict", "reason"],
          additionalProperties: false,
        },
      },
    },
    messages: [
      {
        role: "user",
        content: `Grade a root-cause analysis of a production error against what actually fixed it.

"correct": identifies the mechanism the real fix addresses (what is wrong, where, and why).
"partial": right area or symptom, but misses or muddles the mechanism.
"wrong": a different mechanism, or none.

Ground truth:
${truth}

Analysis to grade:
${actual}`,
      },
    ],
  });
  const text = response.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") return "wrong";
  return (JSON.parse(text.text) as { verdict: "correct" | "partial" | "wrong" }).verdict;
}

// ----------------------------------------------------------------- run

interface Row {
  name: string;
  crashOk: boolean;
  prefetchTop1: boolean | null;
  prefetchTop3: boolean | null;
  suspectOk: boolean | null;
  fixFileOk: boolean | null;
  rootCause: string;
  toolCalls: number | null;
  costUsd: number | null;
  seconds: number;
  note: string;
}

const yn = (v: boolean | null) => (v === null ? "–" : v ? "✓" : "✗");

async function scoreCase(c: EvalCase, client: InstanceType<typeof Anthropic> | null): Promise<Row> {
  const row: Row = {
    name: c.name,
    crashOk: false,
    prefetchTop1: null,
    prefetchTop3: null,
    suspectOk: null,
    fixFileOk: null,
    rootCause: "–",
    toolCalls: null,
    costUsd: null,
    seconds: 0,
    note: "",
  };
  const inTop = (shas: string[], n: number) =>
    c.regression && c.culprits.length ? shas.slice(0, n).some((s) => c.culprits.includes(s)) : null;
  const input = {
    repo: c.repo,
    event: c.event as never,
    deployedSha: c.deployedSha,
    shaSource: c.shaSource,
    prevSha: c.prevSha,
    occurredAt: c.occurredAt,
  };

  if (dry) {
    const frames = extractFrames(input.event);
    const files = await c.repo.listFiles(c.deployedSha);
    const resolved = frames
      .map((f) => ({ ...f, repoPath: matchRepoPath(f.rawPath, files) }))
      .filter((f) => f.inApp && f.repoPath && f.line !== null);
    row.crashOk = resolved[0]?.repoPath === c.crashFile;
    const suspects = await findSuspects(c.repo, {
      deployedSha: c.deployedSha,
      prevSha: c.prevSha,
      errorTime: c.occurredAt,
      stack: resolved.map((f) => ({ path: f.repoPath!, line: f.line! })),
    });
    const shas = suspects.suspects.map((x) => x.sha);
    row.prefetchTop1 = inTop(shas, 1);
    row.prefetchTop3 = inTop(shas, 3);
    return row;
  }

  const a = await analyze({ ...input, anthropic: client! });
  row.crashOk = a.crash?.repoPath === c.crashFile;
  const shas = a.suspects.suspects.map((x) => x.sha);
  row.prefetchTop1 = inTop(shas, 1);
  row.prefetchTop3 = inTop(shas, 3);
  row.toolCalls = a.result.transcript.length;
  row.costUsd = a.result.usage.costUsd;

  const sub = a.result.submission;
  if (!sub) {
    row.note = a.result.failure ?? "no answer";
    row.rootCause = "wrong";
    row.suspectOk = false;
    row.fixFileOk = c.fixFiles ? false : null;
    return row;
  }

  const answer = sub.suspect_commit_sha;
  row.suspectOk =
    answer === null ? c.acceptNoSuspect || c.culprits.length === 0 : c.culprits.includes(answer);
  if (!row.suspectOk) row.note = `blamed ${answer?.slice(0, 8) ?? "none"}`;

  if (c.fixFiles) {
    const pointedAt = new Set(sub.evidence.map((e) => e.file));
    row.fixFileOk = c.fixFiles.some((f) => pointedAt.has(f) || sub.fix.includes(f));
  }
  row.rootCause = await grade(client!, c.groundTruth, `${sub.root_cause}\n\nFix: ${sub.fix}`);
  return row;
}

async function main() {
  if (!dry && !config.ANTHROPIC_API_KEY) {
    throw new Error("Set ANTHROPIC_API_KEY, or run with --dry for the deterministic stages only");
  }
  const client = dry ? null : new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });
  mkdirSync(WORK_DIR, { recursive: true });

  const realCases = real ? loadCases({ includeCandidates }).filter((c) => !only || c.id === only) : [];
  const scenarios = real ? [] : SCENARIOS.filter((s) => !only || s.name === only);
  const total = realCases.length + scenarios.length;
  if (total === 0) {
    throw new Error(
      real
        ? "No real cases to run. Harvest some (npm run harvest -- --repo owner/name) and review them, or add --candidates."
        : `No scenario named ${only}`
    );
  }
  if (real && includeCandidates) {
    console.log("Including unreviewed candidates: results are indicative, not the launch gate.\n");
  }

  const rows: Row[] = [];
  for (const item of [...scenarios, ...realCases]) {
    const started = Date.now();
    const name = "id" in item ? item.id : item.name;
    let row: Row;
    try {
      const c = "id" in item ? await buildReal(item) : buildScenario(item);
      row = await scoreCase(c, client);
    } catch (err) {
      row = {
        name,
        crashOk: false,
        prefetchTop1: null,
        prefetchTop3: null,
        suspectOk: null,
        fixFileOk: null,
        rootCause: "–",
        toolCalls: null,
        costUsd: null,
        seconds: 0,
        note: `error: ${(err as Error).message.slice(0, 120)}`,
      };
    }
    row.seconds = Math.round((Date.now() - started) / 1000);
    rows.push(row);
    console.log(
      `${name.padEnd(32)} crash ${yn(row.crashOk)}  prefetch@1 ${yn(row.prefetchTop1)}  @3 ${yn(row.prefetchTop3)}` +
        (dry ? "" : `  suspect ${yn(row.suspectOk)}  fix-file ${yn(row.fixFileOk)}  root cause ${row.rootCause}`) +
        (row.note ? `  (${row.note})` : "")
    );
  }

  const pct = (xs: Array<boolean | null>) => {
    const scored = xs.filter((x): x is boolean => x !== null);
    return scored.length
      ? `${Math.round((100 * scored.filter(Boolean).length) / scored.length)}% (${scored.filter(Boolean).length}/${scored.length})`
      : "–";
  };
  const useful = rows.map((r) => (dry ? null : r.rootCause === "correct" && r.suspectOk === true));
  const costs = rows.map((r) => r.costUsd).filter((c): c is number => c !== null).sort((a, b) => a - b);
  const summary = [
    `crash frame ${pct(rows.map((r) => r.crashOk))}`,
    `prefetch top-1 ${pct(rows.map((r) => r.prefetchTop1))}`,
    `prefetch top-3 ${pct(rows.map((r) => r.prefetchTop3))}`,
    ...(dry
      ? []
      : [
          `agent suspect ${pct(rows.map((r) => r.suspectOk))}`,
          ...(real ? [`fix file ${pct(rows.map((r) => r.fixFileOk))}`] : []),
          `root cause correct ${pct(rows.map((r) => (r.rootCause === "–" ? null : r.rootCause === "correct")))}`,
          `useful (correct cause + no false blame) ${pct(useful)}`,
          costs.length ? `median cost $${costs[Math.floor(costs.length / 2)].toFixed(3)}` : "",
        ]),
  ].filter(Boolean);
  console.log(`\n${summary.join(" · ")}`);

  const resultsPath = path.resolve("eval/RESULTS.md");
  if (!existsSync(resultsPath)) {
    writeFileSync(resultsPath, "# Eval results\n\nAppended by `npm run eval`. Newest last.\n");
  }
  const setName = real ? (includeCandidates ? "real, incl. unreviewed candidates" : "real (verified)") : "synthetic";
  const mode = dry ? "dry (deterministic only)" : `${config.BUGLENS_MODEL}, ${config.BUGLENS_MAX_TOOL_CALLS} tool calls`;
  appendFileSync(
    resultsPath,
    [
      "",
      `## ${new Date().toISOString().slice(0, 16)}Z — ${setName} — ${mode}`,
      "",
      summary.join(" · "),
      "",
      "| case | crash | prefetch@1 | prefetch@3 | suspect | fix file | root cause | tools | cost | s | note |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
      ...rows.map(
        (r) =>
          `| ${r.name} | ${yn(r.crashOk)} | ${yn(r.prefetchTop1)} | ${yn(r.prefetchTop3)} | ${yn(r.suspectOk)} | ${yn(r.fixFileOk)} | ${r.rootCause} | ${r.toolCalls ?? "–"} | ${r.costUsd !== null ? `$${r.costUsd.toFixed(3)}` : "–"} | ${r.seconds} | ${r.note} |`
      ),
      "",
    ].join("\n")
  );
}

await main();
