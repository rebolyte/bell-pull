import { describe, expect, it } from "bun:test";
import { MAX_TOOL_RESULT_CHARS, toStoredContext } from "./context.ts";

describe("toStoredContext", () => {
  it("drops thinking, keeps only param fields and tool pairing", () => {
    const rounds = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hm", signature: "sig" },
          { type: "redacted_thinking", data: "x" },
          { type: "text", text: "looking", citations: null },
          { type: "tool_use", id: "t1", name: "search", input: { q: "a" }, caller: "x" },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "found" }] },
    ] as never;

    expect(toStoredContext(rounds)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "looking" },
          { type: "tool_use", id: "t1", name: "search", input: { q: "a" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "found" }] },
    ]);
  });

  it("truncates long tool results and keeps error flag", () => {
    const long = "x".repeat(MAX_TOOL_RESULT_CHARS + 10);
    const [result] = toStoredContext([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: long, is_error: true },
          {
            type: "tool_result",
            tool_use_id: "t2",
            content: [{ type: "text", text: "ok" }],
          },
        ],
      },
    ]);

    expect(result.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: `${"x".repeat(MAX_TOOL_RESULT_CHARS)}\n[truncated]`,
        is_error: true,
      },
      { type: "tool_result", tool_use_id: "t2", content: "ok" },
    ]);
  });
});
