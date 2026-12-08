import { describe, expect, it } from "vitest";
import { crashLineMatches, namedIdentifier, parseStack } from "../../eval/stack-trace.js";

describe("parseStack", () => {
  it("parses a V8 trace, skipping frames without a location", () => {
    const text = [
      "Cannot read property 'type' of undefined",
      "TypeError: Cannot read property 'type' of undefined",
      "    at isRedundant (/home/u/p/node_modules/eslint/lib/rules/object-shorthand.js:160:22)",
      "    at Array.every (native)",
      "    at checkConsistency (/home/u/p/node_modules/eslint/lib/rules/object-shorthand.js:196:66)",
      "    at /home/u/p/node_modules/eslint/lib/linter.js:10:5",
      "",
      "Some text after the trace",
    ].join("\n");
    const stack = parseStack(text)!;
    expect(stack.type).toBe("TypeError");
    expect(stack.value).toBe("Cannot read property 'type' of undefined");
    expect(stack.frames.map((f) => [f.fn, f.line])).toEqual([
      ["isRedundant", 160],
      ["checkConsistency", 196],
      [null, 10],
    ]);
  });

  it("handles Windows paths, file URLs, async and error codes", () => {
    const text = [
      "Error [ERR_INVALID_ARG_TYPE]: The \"path\" argument must be of type string",
      "    at async load (file:///C:/app/node_modules/pkg/lib/a.js:3:9)",
      "    at new Thing (C:\\app\\node_modules\\pkg\\lib\\b.js:7:1)",
    ].join("\r\n");
    const stack = parseStack(text)!;
    expect(stack.type).toBe("Error");
    expect(stack.frames[0]).toMatchObject({ fn: "load", path: "file:///C:/app/node_modules/pkg/lib/a.js", line: 3 });
    expect(stack.frames[1]).toMatchObject({ fn: "Thing", line: 7 });
  });

  it("returns null without at least two frames", () => {
    expect(parseStack("TypeError: x is not a function\n    at a (b.js:1:1)")).toBeNull();
    expect(parseStack("no trace here")).toBeNull();
  });
});

describe("crash line checks", () => {
  it("finds the identifier an error names", () => {
    expect(namedIdentifier("Cannot read properties of undefined (reading 'split')")).toBe("split");
    expect(namedIdentifier("this.ensureSearchIndexes is not a function")).toBe("ensureSearchIndexes");
    expect(namedIdentifier("Could not find path")).toBeNull();
  });

  it("accepts the identifier or a throw that quotes the message", () => {
    expect(crashLineMatches("const s = path.split(/\\./g);", "Cannot read properties of undefined (reading 'split')")).toBe(true);
    expect(crashLineMatches("}", "Cannot read properties of undefined (reading 'split')")).toBe(false);
    expect(
      crashLineMatches(
        "throw new Error('Can\\'t customize discriminator option ' + key);",
        "Can't customize discriminator option statics"
      )
    ).toBe(true);
    expect(crashLineMatches("return x;", "Could not find path \"a\" in schema")).toBe(false);
  });
});
