/**
 * The investigation agent: a bounded tool-use loop over the deployed code.
 *
 * The first user message carries everything cheap to prefetch (error,
 * crash-site code, suspect commits). The model then reads, greps, blames and
 * inspects commits until it can call `submit_rca`, within a tool-call budget
 * and a wall-clock deadline. The submission is validated against what the
 * model was actually shown before it is accepted.
 *
 * The message history is append-only (required for thinking blocks and
 * prompt caching): when the budget runs out we tell the model in a new
 * message instead of changing the tool list.
 */

import Anthropic from "@anthropic-ai/sdk";
import { config } from "../utils/config.js";
import { logger } from "../utils/logger.js";
import type { Repo } from "./repo.js";
import {
  SUBMIT_TOOL,
  TOOL_DEFINITIONS,
  ToolError,
  formatToolOutput,
  runTool,
  validateSubmission,
  type RcaSubmission,
  type SeenIndex,
} from "./tools.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

export const SYSTEM_PROMPT = `You investigate production errors and find their root cause in the code.

You are given a production error, the code at the crash site as it was deployed, and the commits that most likely introduced it.
Use the tools to check your hypothesis against the actual code before concluding — read callers, look at what changed, find where a
bad value comes from. The deployed commit is fixed: every tool reads the code exactly as it was running.

When you are confident, or when the evidence runs out, call submit_rca:
- root_cause: the mechanism of the failure, specific to this code — not a restatement of the error message.
- suspect_commit_sha: the commit that introduced the bug, only if the code or diff shows it did. Use null rather than guessing.
- evidence: the lines that prove it. Only cite lines you have seen in this investigation.
- confidence: low when you could not confirm the mechanism in code.

Be economical: you have a small tool budget. Do not re-read code you were already given.`;

export interface TranscriptEntry {
  tool: string;
  input: Record<string, unknown>;
  output: string;
  isError: boolean;
  ms: number;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  requests: number;
  costUsd: number | null;
}

export interface AgentResult {
  submission: RcaSubmission | null;
  failure: string | null;
  transcript: TranscriptEntry[];
  notes: string[];
  usage: AgentUsage;
  model: string;
}

// $ per 1M tokens: [input, output, cache read]. Cache writes bill at 1.25x input.
const PRICING: Record<string, [number, number, number]> = {
  "claude-fable-5-1": [10, 50, 0.25],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-sonnet-4-6": [3, 15, 0.3],
  "claude-haiku-4-5": [1, 5, 0.1],
};

function estimateCost(model: string, u: AgentUsage): number | null {
  const p = PRICING[model];
  if (!p) return null;
  const [inp, out, read] = p;
  return (
    (u.inputTokens * inp +
      u.cacheWriteTokens * inp * 1.25 +
      u.cacheReadTokens * read +
      u.outputTokens * out) /
    1_000_000
  );
}

const MAX_OUTPUT_TOKENS = 16_000;
const EXTRA_TURNS_AFTER_BUDGET = 2;

let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) {
    if (!config.ANTHROPIC_API_KEY) {
      throw new Error("ANTHROPIC_API_KEY is not set");
    }
    client = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });
  }
  return client;
}

/** Server-side refusal fallbacks are available on the Opus 5 / Fable 5 families. */
function supportsDefaultFallbacks(model: string): boolean {
  return /^claude-(opus-5|fable-5)/.test(model);
}

export async function investigate(opts: {
  repo: Repo;
  deployedSha: string;
  seen: SeenIndex;
  briefing: string;
  /** Injected in tests. */
  anthropic?: Anthropic;
}): Promise<AgentResult> {
  const { repo, deployedSha, seen, briefing } = opts;
  const anthropic = opts.anthropic ?? getClient();
  const model = config.BUGLENS_MODEL;
  const maxToolCalls = config.BUGLENS_MAX_TOOL_CALLS;
  const deadline = Date.now() + config.BUGLENS_RCA_TIMEOUT_MS;

  const messages: MessageParam[] = [{ role: "user", content: briefing }];
  const transcript: TranscriptEntry[] = [];
  const notes: string[] = [];
  const usage: AgentUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 0,
    costUsd: null,
  };

  let toolCalls = 0;
  let validationRetries = 0;
  let nudged = false;
  let turnsAfterBudget = 0;

  const finish = (
    submission: RcaSubmission | null,
    failure: string | null
  ): AgentResult => {
    usage.costUsd = estimateCost(model, usage);
    return { submission, failure, transcript, notes, usage, model };
  };

  for (;;) {
    const budgetSpent = toolCalls >= maxToolCalls || Date.now() > deadline;
    if (budgetSpent && ++turnsAfterBudget > EXTRA_TURNS_AFTER_BUDGET) {
      return finish(null, "Agent did not submit an answer within its budget");
    }

    const response = await anthropic.beta.messages.create({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: SYSTEM_PROMPT,
      tools: TOOL_DEFINITIONS,
      messages,
      cache_control: { type: "ephemeral" },
      ...(config.BUGLENS_EFFORT
        ? { output_config: { effort: config.BUGLENS_EFFORT } }
        : {}),
      ...(supportsDefaultFallbacks(model)
        ? {
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default" as const,
          }
        : {}),
    });

    usage.requests++;
    usage.inputTokens += response.usage.input_tokens;
    usage.outputTokens += response.usage.output_tokens;
    usage.cacheReadTokens += response.usage.cache_read_input_tokens ?? 0;
    usage.cacheWriteTokens += response.usage.cache_creation_input_tokens ?? 0;

    if (response.stop_reason === "refusal") {
      return finish(null, "The model declined to analyze this error");
    }

    messages.push({ role: "assistant", content: response.content });
    for (const block of response.content) {
      if (block.type === "text" && block.text.trim()) {
        notes.push(block.text.trim());
      }
    }

    const toolUses = response.content.filter(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use"
    );

    if (toolUses.length === 0) {
      if (response.stop_reason === "max_tokens" || nudged) {
        return finish(null, `Agent stopped without submitting (${response.stop_reason})`);
      }
      nudged = true;
      messages.push({
        role: "user",
        content: `Call ${SUBMIT_TOOL} now with your conclusion.`,
      });
      continue;
    }

    const results: ToolResult[] = [];
    let accepted: RcaSubmission | null = null;

    for (const use of toolUses) {
      const input = (use.input ?? {}) as Record<string, unknown>;
      const started = Date.now();

      if (use.name === SUBMIT_TOOL) {
        const { submission, problems } = await validateSubmission(
          repo,
          deployedSha,
          seen,
          input
        );
        if (submission) {
          accepted = submission;
          results.push({ type: "tool_result", tool_use_id: use.id, content: "Accepted." });
          continue;
        }
        validationRetries++;
        const message = `Rejected:\n- ${problems.join("\n- ")}\nFix these and call ${SUBMIT_TOOL} again.`;
        results.push({ type: "tool_result", tool_use_id: use.id, content: message, is_error: true });
        transcript.push({ tool: use.name, input, output: message, isError: true, ms: Date.now() - started });
        continue;
      }

      if (budgetSpent) {
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: `Tool budget exhausted. Call ${SUBMIT_TOOL} now with your best conclusion.`,
          is_error: true,
        });
        continue;
      }

      toolCalls++;
      let output: string;
      let isError = false;
      try {
        output = formatToolOutput(await runTool(repo, deployedSha, seen, use.name, input));
      } catch (err) {
        isError = true;
        output = err instanceof ToolError ? err.message : `Tool failed: ${(err as Error).message}`;
        if (!(err instanceof ToolError)) {
          logger.warn({ err, tool: use.name }, "Agent tool failed");
        }
      }
      results.push({ type: "tool_result", tool_use_id: use.id, content: output, is_error: isError });
      transcript.push({ tool: use.name, input, output, isError, ms: Date.now() - started });
    }

    if (accepted) {
      return finish(accepted, null);
    }
    if (validationRetries > 1) {
      return finish(null, "Agent's answer cited evidence it had not seen");
    }

    // All tool results for one assistant turn go back in a single message.
    const content: Anthropic.Beta.BetaContentBlockParam[] = [...results];
    if (!budgetSpent && toolCalls >= maxToolCalls) {
      content.push({
        type: "text",
        text: `That was your last tool call. Call ${SUBMIT_TOOL} next.`,
      });
    }
    messages.push({ role: "user", content });
  }
}
