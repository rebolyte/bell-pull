import { describe, expect, it } from "bun:test";
import { definitions } from "./index.ts";

describe("tool definitions", () => {
  it("advertise strict closed schemas without unsupported keywords", () => {
    expect(definitions).toHaveLength(6);
    for (const tool of definitions) {
      expect(tool).toMatchObject({
        strict: true,
        input_schema: { type: "object", additionalProperties: false },
      });
      const schema = JSON.stringify(tool.input_schema);
      expect(schema).not.toMatch(/"(minimum|maximum|pattern|minLength|maxLength)":/);
      const objects = [...schema.matchAll(/"type":"object"/g)].length;
      const closed = [...schema.matchAll(/"additionalProperties":false/g)].length;
      expect(closed).toBe(objects);
    }
  });
});
