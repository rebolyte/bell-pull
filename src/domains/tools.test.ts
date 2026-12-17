import { describe, expect, it } from "bun:test";
import * as z from "zod";
import { makeParser, runParsed, toToolResult, type Outcome } from "./tools.ts";

const call = { id: "tu_1", name: "t", input: {} };

describe("makeParser", () => {
  const parse = makeParser({ a: z.strictObject({ n: z.int() }) });

  it("parses valid input", () => {
    expect(parse({ ...call, name: "a", input: { n: 1 } })).toEqual({
      kind: "ok",
      call: { ...call, name: "a", input: { n: 1 } },
      action: { name: "a", input: { n: 1 } },
    });
  });

  it("returns readable error for invalid input", () => {
    const r = parse({ ...call, name: "a", input: { n: "x" } });
    expect(r.kind).toBe("invalid");
    if (r.kind === "invalid") expect(r.error).toContain("n");
  });

  it("returns unknown for unknown and inherited names", () => {
    expect(parse({ ...call, name: "nope" }).kind).toBe("unknown");
    expect(parse({ ...call, name: "toString" }).kind).toBe("unknown");
    expect(parse({ ...call, name: "constructor" }).kind).toBe("unknown");
  });
});

describe("runParsed", () => {
  const run = runParsed<{ name: "a"; input: number }>(() => {
    throw new Error("must not execute");
  });

  it("turns invalid into failed outcome without executing", async () => {
    const o = (await run({ kind: "invalid", call, error: "bad" }))._unsafeUnwrap();
    expect(o).toMatchObject({ kind: "failed", failed: 1 });
    expect(o.kind === "failed" && o.error).toContain("bad");
  });

  it("turns unknown into failed outcome without executing", async () => {
    const o = (await run({ kind: "unknown", call }))._unsafeUnwrap();
    expect(o).toMatchObject({ kind: "failed", failed: 1, error: "unknown tool: t" });
  });
});

describe("toToolResult", () => {
  it("maps done without is_error", () => {
    const o: Outcome = { kind: "done", call, summary: "ok", changed: 1, failed: 0 };
    expect(toToolResult(o)).toEqual({ type: "tool_result", tool_use_id: "tu_1", content: "ok" });
  });

  it("maps failed with is_error", () => {
    const o: Outcome = { kind: "failed", call, error: "bad", failed: 1 };
    expect(toToolResult(o)).toEqual({
      type: "tool_result",
      tool_use_id: "tu_1",
      content: "bad",
      is_error: true,
    });
  });
});
