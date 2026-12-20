import { describe, expect, it } from "bun:test";
import { MAX_TOOL_RESULT_CHARS, toStoredContext } from "./context.ts";

describe("toStoredContext", () => {
  it("caps long tool results so stored history stays bounded", () => {
    const long = "x".repeat(MAX_TOOL_RESULT_CHARS + 10);
    const [stored] = toStoredContext([
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: long }] },
    ]);

    expect(stored.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: `${"x".repeat(MAX_TOOL_RESULT_CHARS)}\n[truncated]`,
      },
    ]);
  });
});
