import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  extractIncomingError,
  hasStackTrace,
  isDevEnvironment,
  verifySentrySignature,
} from "../../src/rca/sentry-payload.js";

const sentryEvent = {
  event_id: "abc123",
  timestamp: 1700000000,
  environment: "production",
  release: "web@1a2b3c4d",
  issue_id: 4242,
  project: 17,
  exception: {
    values: [
      {
        type: "TypeError",
        value: "Cannot read properties of undefined (reading 'id')",
        stacktrace: { frames: [{ filename: "src/a.ts", lineno: 3, in_app: true }] },
      },
    ],
  },
};

describe("extractIncomingError", () => {
  it("reads the alert-rule action shape (data.event)", () => {
    const incoming = extractIncomingError({
      action: "triggered",
      data: { event: sentryEvent, triggered_rule: "New issue" },
    });
    expect(incoming).not.toBeNull();
    expect(incoming!.sentryEventId).toBe("abc123");
    expect(incoming!.signature).toBe("issue:4242");
    expect(incoming!.project).toBe("17");
    expect(incoming!.title).toBe("TypeError: Cannot read properties of undefined (reading 'id')");
    expect(incoming!.occurredAt.toISOString()).toBe("2023-11-14T22:13:20.000Z");
  });

  it("reads the error-resource shape (data.error)", () => {
    const incoming = extractIncomingError({ action: "created", data: { error: sentryEvent } });
    expect(incoming?.sentryEventId).toBe("abc123");
  });

  it("reads the legacy plugin shape with project_slug", () => {
    const incoming = extractIncomingError({ project_slug: "web", event: sentryEvent });
    expect(incoming?.project).toBe("web");
  });

  it("falls back to a hash of type and message without an issue id", () => {
    const { issue_id: _ignored, ...noIssue } = sentryEvent;
    const a = extractIncomingError(noIssue)!;
    const b = extractIncomingError({ ...noIssue, event_id: "other" })!;
    expect(a.signature).toMatch(/^hash:/);
    expect(a.signature).toBe(b.signature);
  });

  it("returns null for payloads without an event", () => {
    expect(extractIncomingError({ action: "installation" })).toBeNull();
    expect(extractIncomingError("nope")).toBeNull();
  });
});

describe("filters", () => {
  it("detects dev environments and stack traces", () => {
    expect(isDevEnvironment("development")).toBe(true);
    expect(isDevEnvironment("production")).toBe(false);
    expect(isDevEnvironment(undefined)).toBe(false);
    expect(hasStackTrace(extractIncomingError(sentryEvent)!.event)).toBe(true);
  });
});

describe("verifySentrySignature", () => {
  const secret = "s3cret";
  const body = Buffer.from(JSON.stringify(sentryEvent));
  const good = crypto.createHmac("sha256", secret).update(body).digest("hex");

  it("accepts a valid signature", () => {
    expect(verifySentrySignature(body, good, secret)).toBe(true);
    expect(verifySentrySignature(body, `sha256=${good}`, secret)).toBe(true);
  });

  it("rejects missing, malformed and wrong signatures", () => {
    expect(verifySentrySignature(body, undefined, secret)).toBe(false);
    expect(verifySentrySignature(body, "zz-not-hex", secret)).toBe(false);
    const wrong = (good[0] === "a" ? "b" : "a") + good.slice(1);
    expect(verifySentrySignature(body, wrong, secret)).toBe(false);
    expect(verifySentrySignature(Buffer.from("tampered"), good, secret)).toBe(false);
  });
});
