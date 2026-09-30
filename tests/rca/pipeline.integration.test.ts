/**
 * End-to-end pipeline against a real Postgres:
 *   signed Sentry webhook -> events/rcas rows -> runRca (fixture git repo,
 *   scripted model) -> stored result -> Slack payload -> GET /api/rcas/:id.
 *
 * Runs only when TEST_DATABASE_URL points at an empty, disposable database:
 *   TEST_DATABASE_URL=postgres://localhost:5432/buglens_test npm test
 * Redis and the Anthropic API are replaced with in-process fakes.
 */

import crypto from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFixtureRepo, lines, type FixtureRepo } from "./git-fixture.js";

const DB_URL = process.env.TEST_DATABASE_URL;
const WEBHOOK_SECRET = "whsec-test";
const SLACK_PORT = 58765;

// Config is parsed on first import, so the environment is set before any
// module loads. Fakes are hoisted so the module mocks below can see them.
const fakes = vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) {
    Object.assign(process.env, {
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      SENTRY_WEBHOOK_SECRET: "whsec-test",
      ANTHROPIC_API_KEY: "test-key",
      GITHUB_REPO: "acme/app",
      SLACK_WEBHOOK_URL: "http://127.0.0.1:58765/hook",
      PUBLIC_URL: "https://buglens.example.com",
    });
  }
  return {
    enqueued: [] as string[],
    repo: null as unknown,
    slackBodies: [] as unknown[],
    modelTurns: [] as Array<Array<Record<string, unknown>>>,
  };
});

vi.mock("../../src/rca/queue.js", () => ({
  enqueueRca: async (id: string) => {
    fakes.enqueued.push(id);
  },
  startRcaWorker: () => ({ close: async () => undefined }),
}));

vi.mock("../../src/rca/repo.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/rca/repo.js")>();
  return { ...actual, openRepo: async () => fakes.repo };
});

vi.mock("@anthropic-ai/sdk", () => {
  class FakeAnthropic {
    beta = {
      messages: {
        create: async () => {
          const content = fakes.modelTurns.shift() ?? [];
          return {
            content,
            stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
            usage: { input_tokens: 2000, output_tokens: 300 },
          };
        },
      },
    };
  }
  return { default: FakeAnthropic };
});

vi.mock("../../src/rca/github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/rca/github.js")>();
  return { ...actual, findPullRequest: async () => ({ number: 42, title: "Cache users", url: "https://github.com/acme/app/pull/42" }) };
});

describe.skipIf(!DB_URL)("pipeline (integration)", () => {
  let fx: FixtureRepo;
  let culprit: string;
  let slack: http.Server;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pool: any;

  beforeAll(async () => {
    slack = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        fakes.slackBodies.push(JSON.parse(body));
        res.end("ok");
      });
    });
    await new Promise<void>((r) => slack.listen(SLACK_PORT, "127.0.0.1", r));

    fx = createFixtureRepo();
    fx.commit("initial", { "src/users/service.ts": lines(60, { 42: "  if (!user) return null;" }) });
    culprit = fx.commit("Cache users", { "src/users/service.ts": lines(60, { 42: "  return user.profile.name;" }) }, { author: "Ada <ada@example.com>" });
    fakes.repo = fx.repo;

    ({ pool } = await import("../../src/db/client.js"));
    // Fresh schema from the single migration.
    await pool.query("DROP TABLE IF EXISTS feedback, rcas, events, deployments CASCADE");
    const migration = createRequire(import.meta.url)("../../migrations/001_init.cjs") as {
      up: (pgm: { sql: (s: string) => void }) => void;
    };
    const statements: string[] = [];
    migration.up({ sql: (s) => statements.push(s) });
    for (const sql of statements) await pool.query(sql);
    // Newer deploy first, so the culprit is in the deploy range.
    const [first] = (await fx.repo.git(["rev-list", "--max-parents=0", "HEAD"])).trim().split("\n");
    await pool.query(
      `INSERT INTO deployments (repo, sha, environment, deployed_at) VALUES
         ('acme/app', $1, 'production', now() - interval '2 days'),
         ('acme/app', $2, 'production', now() - interval '1 hour')`,
      [first, culprit]
    );

    ({ server } = await import("../../src/api/app.js"));
  });

  afterAll(async () => {
    await server?.close();
    await pool?.end();
    slack?.close();
    fx?.cleanup();
  });

  const event = {
    event_id: "evt-1",
    timestamp: Date.now() / 1000,
    environment: "production",
    issue_id: 777,
    exception: {
      values: [
        {
          type: "TypeError",
          value: "Cannot read properties of undefined (reading 'profile')",
          stacktrace: {
            frames: [
              { filename: "node_modules/express/lib/router.js", lineno: 10, in_app: false },
              { filename: "/app/src/users/service.ts", lineno: 42, function: "getDisplayName", in_app: true },
            ],
          },
        },
      ],
    },
  };

  function signed(body: unknown) {
    const payload = JSON.stringify(body);
    return {
      method: "POST" as const,
      url: "/api/webhooks/sentry",
      payload,
      headers: {
        "content-type": "application/json",
        "sentry-hook-resource": "event_alert",
        "sentry-hook-signature": crypto.createHmac("sha256", WEBHOOK_SECRET).update(payload).digest("hex"),
      },
    };
  }

  it("rejects an unsigned webhook", async () => {
    const res = await server.inject({ ...signed({}), headers: { "content-type": "application/json" } });
    expect(res.statusCode).toBe(401);
  });

  it("investigates a Sentry alert end to end", async () => {
    const res = await server.inject(signed({ action: "triggered", data: { event } }));
    expect(res.statusCode).toBe(202);
    const rcaId = res.json().rca_id as string;
    expect(fakes.enqueued).toEqual([rcaId]);

    // The same issue again is deduplicated.
    const again = await server.inject(signed({ action: "triggered", data: { event: { ...event, event_id: "evt-2" } } }));
    expect(again.json().status).toBe("duplicate");

    fakes.modelTurns.push(
      [{ type: "tool_use", id: "t1", name: "git_blame", input: { path: "src/users/service.ts", start_line: 40, end_line: 44 } }],
      [
        {
          type: "tool_use",
          id: "t2",
          name: "submit_rca",
          input: {
            root_cause: "The cache change removed the null guard; unknown users are undefined.",
            suspect_commit_sha: culprit,
            fix: "Restore the `if (!user)` guard.",
            confidence: 0.85,
            evidence: [{ file: "src/users/service.ts", line: 42, why: "dereferences user" }],
          },
        },
      ]
    );

    const { runRca } = await import("../../src/rca/run-rca.js");
    await runRca(rcaId);

    const api = await server.inject({
      method: "GET",
      url: `/api/rcas/${rcaId}`,
      headers: { authorization: `Bearer ${process.env.BUGLENS_ADMIN_TOKEN}` },
    });
    expect(api.statusCode).toBe(200);
    const rca = api.json();
    expect(rca.status).toBe("done");
    expect(rca.deployed_sha).toBe(culprit);
    expect(rca.deployed_sha_source).toBe("from deploy tracking");
    expect(rca.crash_frame.repoPath).toBe("src/users/service.ts");
    expect(rca.suspect_search.mode).toBe("deploy_range");
    expect(rca.suspect_search.suspects[0].sha).toBe(culprit);
    expect(rca.suspect_commit).toMatchObject({ sha: culprit, author: "Ada", pr: { number: 42 } });
    expect(rca.investigation).toHaveLength(1);
    expect(rca.usage.requests).toBe(2);

    const slackMsg = JSON.stringify(fakes.slackBodies[0]);
    expect(slackMsg).toContain("Cannot read properties of undefined");
    expect(slackMsg).toContain(culprit.slice(0, 7));
    expect(slackMsg).toContain(`https://buglens.example.com/rca/${rcaId}`);

    const unauth = await server.inject({ method: "GET", url: `/api/rcas/${rcaId}` });
    expect(unauth.statusCode).toBe(401);

    const fb = await server.inject({
      method: "POST",
      url: `/api/rcas/${rcaId}/feedback`,
      payload: { verdict: "up" },
      headers: { authorization: `Bearer ${process.env.BUGLENS_ADMIN_TOKEN}` },
    });
    expect(fb.statusCode).toBe(201);
  });

  it("records deploys from CI", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/api/deploys",
      payload: { repo: "acme/app", sha: culprit, environment: "staging" },
      headers: { authorization: `Bearer ${process.env.BUGLENS_ADMIN_TOKEN}` },
    });
    expect(res.statusCode).toBe(201);
  });
});
