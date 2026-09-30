/**
 * RCA eval harness.
 *
 *   npm run eval                 # all scenarios, full agent + grading (uses ANTHROPIC_API_KEY)
 *   npm run eval -- --dry        # deterministic stages only (crash frame, suspect ranking), free
 *   npm run eval -- --case off-by-one
 *
 * Each scenario is built as a git repo with fixed dates under eval/.work,
 * run through the same analyze() the worker uses, and scored. Results are
 * appended to eval/RESULTS.md.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused@localhost/unused";
process.env.BUGLENS_ADMIN_TOKEN ??= "eval-token-not-used-0000";
process.env.LOG_LEVEL ??= "error";

const { SCENARIOS } = await import("../eval/scenarios.js");
const { analyze } = await import("../src/rca/analyze.js");
const { extractFrames, matchRepoPath } = await import("../src/rca/frames.js");
const { findSuspects } = await import("../src/rca/suspects.js");
const { Repo } = await import("../src/rca/repo.js");
const { config } = await import("../src/utils/config.js");
const { default: Anthropic } = await import("@anthropic-ai/sdk");

type Scenario = (typeof SCENARIOS)[number];

const ERROR_TIME = new Date("2026-09-20T12:00:00Z");
const WORK_DIR = path.resolve("eval/.work");
const args = process.argv.slice(2);
const dry = args.includes("--dry");
const only = args.includes("--case") ? args[args.indexOf("--case") + 1] : null;

interface Built {
  repo: InstanceType<typeof Repo>;
  shas: { culprit: string | null; previousDeploy: string | null; deployed: string };
  event: Record<string, unknown>;
}

function buildScenario(s: Scenario): Built {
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
    const date = new Date(ERROR_TIME.getTime() - step.daysBeforeError * 86_400_000).toISOString();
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

  const repo = new Repo(`eval/${s.name}`, dir);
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

  const event = {
    event_id: `eval-${s.name}`,
    timestamp: ERROR_TIME.getTime() / 1000,
    environment: "production",
    level: "error",
    platform: "node",
    exception: { values: [{ type: s.error.type, value: s.error.value, stacktrace: { frames } }] },
  };

  return {
    repo,
    shas: { culprit, previousDeploy: s.deployTracking ? previousDeploy : null, deployed },
    event,
  };
}

async function grade(
  client: InstanceType<typeof Anthropic>,
  expected: string,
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
        content: `Grade a root-cause analysis of a production error against the known answer.

"correct": identifies the same mechanism (what is undefined/wrong and why).
"partial": right area or symptom but misses or muddles the mechanism.
"wrong": different or no mechanism.

Known root cause:
${expected}

Analysis to grade:
${actual}`,
      },
    ],
  });
  const text = response.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") return "wrong";
  return (JSON.parse(text.text) as { verdict: "correct" | "partial" | "wrong" }).verdict;
}

interface Row {
  name: string;
  crashOk: boolean;
  prefetchTop1: boolean | null;
  prefetchTop3: boolean | null;
  suspectOk: boolean | null;
  rootCause: string;
  toolCalls: number | null;
  costUsd: number | null;
  seconds: number;
  note: string;
}

const yn = (v: boolean | null) => (v === null ? "–" : v ? "✓" : "✗");

async function main() {
  const scenarios = SCENARIOS.filter((s) => !only || s.name === only);
  if (scenarios.length === 0) throw new Error(`No scenario named ${only}`);
  if (!dry && !config.ANTHROPIC_API_KEY) {
    throw new Error("Set ANTHROPIC_API_KEY, or run with --dry for the deterministic stages only");
  }
  const client = dry ? null : new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });
  mkdirSync(WORK_DIR, { recursive: true });

  const rows: Row[] = [];
  for (const s of scenarios) {
    const started = Date.now();
    const built = buildScenario(s);
    const { culprit } = built.shas;
    const inTop = (list: string[], n: number) => (culprit ? list.slice(0, n).includes(culprit) : null);

    const common = {
      repo: built.repo,
      event: built.event as never,
      deployedSha: built.shas.deployed,
      shaSource: built.shas.previousDeploy ? "from deploy tracking" : "from release",
      prevSha: built.shas.previousDeploy,
      occurredAt: ERROR_TIME,
    };

    const row: Row = {
      name: s.name,
      crashOk: false,
      prefetchTop1: null,
      prefetchTop3: null,
      suspectOk: null,
      rootCause: "–",
      toolCalls: null,
      costUsd: null,
      seconds: 0,
      note: "",
    };

    try {
      if (dry) {
        // Crash frame + suspect ranking without the agent.
        const frames = extractFrames(common.event);
        const files = await built.repo.listFiles(common.deployedSha);
        const resolved = frames
          .map((f) => ({ ...f, repoPath: matchRepoPath(f.rawPath, files) }))
          .filter((f) => f.repoPath && f.line !== null);
        row.crashOk = resolved[0]?.repoPath === s.expected.crashFile;
        const suspects = await findSuspects(built.repo, {
          deployedSha: common.deployedSha,
          prevSha: common.prevSha,
          errorTime: ERROR_TIME,
          stack: resolved.map((f) => ({ path: f.repoPath!, line: f.line! })),
        });
        const shas = suspects.suspects.map((x) => x.sha);
        row.prefetchTop1 = inTop(shas, 1);
        row.prefetchTop3 = inTop(shas, 3);
      } else {
        const a = await analyze({ ...common, anthropic: client! });
        row.crashOk = a.crash?.repoPath === s.expected.crashFile;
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
        } else {
          const answer = sub.suspect_commit_sha;
          row.suspectOk = s.expected.acceptableSuspects.some((acc) =>
            acc === null ? answer === null : answer === culprit
          );
          row.rootCause = await grade(client!, s.expected.rootCause, `${sub.root_cause}\n\nFix: ${sub.fix}`);
          if (!row.suspectOk) row.note = `blamed ${answer?.slice(0, 8) ?? "none"}`;
        }
      }
    } catch (err) {
      row.note = `error: ${(err as Error).message.slice(0, 120)}`;
    }
    row.seconds = Math.round((Date.now() - started) / 1000);
    rows.push(row);
    console.log(
      `${s.name.padEnd(28)} crash ${yn(row.crashOk)}  prefetch@1 ${yn(row.prefetchTop1)}  @3 ${yn(row.prefetchTop3)}` +
        (dry ? "" : `  suspect ${yn(row.suspectOk)}  root cause ${row.rootCause}`) +
        (row.note ? `  (${row.note})` : "")
    );
  }

  const pct = (xs: Array<boolean | null>) => {
    const scored = xs.filter((x): x is boolean => x !== null);
    return scored.length ? `${Math.round((100 * scored.filter(Boolean).length) / scored.length)}%` : "–";
  };
  const useful = rows.map((r) => (dry ? null : r.rootCause === "correct" && r.suspectOk === true));
  const costs = rows.map((r) => r.costUsd).filter((c): c is number => c !== null);
  const summary = [
    `crash frame ${pct(rows.map((r) => r.crashOk))}`,
    `prefetch top-1 ${pct(rows.map((r) => r.prefetchTop1))}`,
    `prefetch top-3 ${pct(rows.map((r) => r.prefetchTop3))}`,
    ...(dry
      ? []
      : [
          `agent suspect ${pct(rows.map((r) => r.suspectOk))}`,
          `root cause correct ${pct(rows.map((r) => (r.rootCause === "–" ? null : r.rootCause === "correct")))}`,
          `useful (correct cause + no false blame) ${pct(useful)}`,
          costs.length ? `median cost $${costs.sort((a, b) => a - b)[Math.floor(costs.length / 2)].toFixed(3)}` : "",
        ]),
  ].filter(Boolean);
  console.log(`\n${summary.join(" · ")}`);

  const resultsPath = path.resolve("eval/RESULTS.md");
  if (!existsSync(resultsPath)) {
    writeFileSync(resultsPath, "# Eval results\n\nAppended by `npm run eval`. Newest last.\n");
  }
  const table = [
    "",
    `## ${new Date().toISOString().slice(0, 16)}Z — ${dry ? "dry (deterministic only)" : `${config.BUGLENS_MODEL}, ${config.BUGLENS_MAX_TOOL_CALLS} tool calls`}`,
    "",
    summary.join(" · "),
    "",
    "| case | crash | prefetch@1 | prefetch@3 | suspect | root cause | tools | cost | s | note |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.name} | ${yn(r.crashOk)} | ${yn(r.prefetchTop1)} | ${yn(r.prefetchTop3)} | ${yn(r.suspectOk)} | ${r.rootCause} | ${r.toolCalls ?? "–"} | ${r.costUsd !== null ? `$${r.costUsd.toFixed(3)}` : "–"} | ${r.seconds} | ${r.note} |`
    ),
    "",
  ].join("\n");
  appendFileSync(resultsPath, table);
}

await main();
