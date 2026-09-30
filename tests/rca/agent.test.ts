import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { investigate } from "../../src/rca/agent.js";
import { SeenIndex } from "../../src/rca/tools.js";
import { createFixtureRepo, lines, type FixtureRepo } from "./git-fixture.js";

let fx: FixtureRepo;
let deployed: string;

beforeAll(() => {
  fx = createFixtureRepo();
  deployed = fx.commit("add handler", {
    "src/a.ts": lines(50, { 20: "send(token.value);" }),
  });
});
afterAll(() => fx.cleanup());

type Block = Record<string, unknown>;

/** A fake client that replays scripted assistant turns and records requests. */
function scriptedClient(turns: Block[][]) {
  const requests: Array<{ messages: unknown[] }> = [];
  let i = 0;
  const client = {
    beta: {
      messages: {
        create: async (params: { messages: unknown[] }) => {
          requests.push({ messages: structuredClone(params.messages) });
          const content = turns[Math.min(i++, turns.length - 1)];
          return {
            content,
            stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
            usage: {
              input_tokens: 1000,
              output_tokens: 100,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          };
        },
      },
    },
  };
  return { client: client as unknown as Anthropic, requests };
}

let nextId = 0;
const toolUse = (name: string, input: Record<string, unknown>): Block => ({
  type: "tool_use",
  id: `tu_${nextId++}`,
  name,
  input,
});

const submit = (overrides: Record<string, unknown> = {}) =>
  toolUse("submit_rca", {
    root_cause: "token is undefined when the session expired",
    suspect_commit_sha: null,
    fix: "Check token before send",
    confidence: 0.7,
    evidence: [{ file: "src/a.ts", line: 20, why: "dereferences token" }],
    ...overrides,
  });

function run(client: Anthropic, seen = new SeenIndex()) {
  return investigate({
    repo: fx.repo,
    deployedSha: deployed,
    seen,
    briefing: "## Error\nTypeError",
    anthropic: client,
  });
}

describe("investigate", () => {
  it("runs tools, then accepts a valid submission", async () => {
    const { client, requests } = scriptedClient([
      [
        { type: "text", text: "Reading the crash site." },
        toolUse("read_file", { path: "src/a.ts", start_line: 15, end_line: 25 }),
      ],
      [submit()],
    ]);

    const result = await run(client);

    expect(result.failure).toBeNull();
    expect(result.submission?.root_cause).toContain("token is undefined");
    expect(result.transcript).toHaveLength(1);
    expect(result.transcript[0].output).toContain("send(token.value)");
    expect(result.notes).toEqual(["Reading the crash site."]);
    expect(result.usage.requests).toBe(2);
    expect(result.usage.costUsd).toBeGreaterThan(0);

    // Append-only history: the second request starts with the first one's messages.
    const [first, second] = requests;
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
  });

  it("rejects evidence the agent never saw, then accepts the corrected answer", async () => {
    const { client, requests } = scriptedClient([
      [submit({ evidence: [{ file: "src/a.ts", line: 20, why: "guess" }] })],
      [toolUse("read_file", { path: "src/a.ts", start_line: 18, end_line: 22 })],
      [submit()],
    ]);

    const result = await run(client);

    expect(result.submission).not.toBeNull();
    const rejection = JSON.stringify(requests[1].messages.at(-1));
    expect(rejection).toContain("was not shown in this investigation");
  });

  it("stops granting tools after the budget and fails if the agent never submits", async () => {
    const grep = () => [toolUse("grep", { pattern: "token" })];
    const { client, requests } = scriptedClient(Array.from({ length: 30 }, grep));

    const result = await run(client);

    expect(result.submission).toBeNull();
    expect(result.failure).toContain("budget");
    expect(result.transcript).toHaveLength(8); // BUGLENS_MAX_TOOL_CALLS default
    expect(requests.length).toBeLessThanOrEqual(8 + 2);
    expect(JSON.stringify(requests.at(-1)!.messages.at(-1))).toContain("Tool budget exhausted");
  });

  it("nudges once when the model stops without calling submit_rca", async () => {
    const seen = new SeenIndex();
    seen.addRange("src/a.ts", 15, 25);
    const { client, requests } = scriptedClient([
      [{ type: "text", text: "I think it's the token." }],
      [submit()],
    ]);

    const result = await run(client, seen);

    expect(result.submission).not.toBeNull();
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain("Call submit_rca now");
  });

  it("returns tool errors to the model instead of throwing", async () => {
    const seen = new SeenIndex();
    seen.addRange("src/a.ts", 15, 25);
    const { client } = scriptedClient([
      [toolUse("read_file", { path: "src/missing.ts", start_line: 1, end_line: 5 })],
      [submit()],
    ]);

    const result = await run(client, seen);

    expect(result.transcript[0].isError).toBe(true);
    expect(result.transcript[0].output).toContain("File not found");
    expect(result.submission).not.toBeNull();
  });
});
