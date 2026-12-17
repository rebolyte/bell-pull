import { describe, expect, it } from "bun:test";
import { configSchema, resolvePrompts } from "./schema.ts";
import { extractFieldsFromSchema } from "../../services/config-schema.ts";
import { parseFormToConfig } from "../../utils/form.ts";

describe("telegram config memory settings", () => {
  it("applies defaults", () => {
    const c = configSchema.parse({});
    expect(c.memoryInlineThreshold).toBe(200);
    expect(c.memoryDaysBack).toBe(7);
    expect(c.memoryDaysAhead).toBe(14);
    expect(c.memoryRecentUndated).toBe(50);
  });

  it("loads stored configs lacking the new keys", () => {
    const c = configSchema.parse({ backstory: "b", systemPrompt: "s" });
    expect(c.backstory).toBe("b");
    expect(c.memoryInlineThreshold).toBe(200);
  });

  it("rejects negative and non-integer values", () => {
    expect(configSchema.safeParse({ memoryDaysBack: -1 }).success).toBe(false);
    expect(configSchema.safeParse({ memoryDaysBack: 1.5 }).success).toBe(false);
    expect(configSchema.safeParse({ memoryDaysBack: 0 }).success).toBe(true);
  });

  it("round-trips through the dashboard form", () => {
    const fields = extractFieldsFromSchema(configSchema);
    expect(fields.find((f) => f.key === "memoryDaysAhead")?.type).toBe("number");
    const parsed = configSchema.parse(
      parseFormToConfig(
        { memoryDaysAhead: "0", memoryDaysBack: "", memoryRecentUndated: "9" },
        fields,
      ),
    );
    expect(parsed.memoryDaysAhead).toBe(0);
    expect(parsed.memoryDaysBack).toBe(7);
    expect(parsed.memoryRecentUndated).toBe(9);
  });

  it("extracts memory fields as number with description and default", () => {
    const fields = extractFieldsFromSchema(configSchema);
    const f = fields.find((x) => x.key === "memoryDaysBack");
    expect(f?.type).toBe("number");
    expect(f?.description).toBe("Days of past dated memories to include");
    expect(f?.defaultValue).toBe(7);
    for (const k of ["memoryInlineThreshold", "memoryDaysAhead", "memoryRecentUndated"]) {
      const g = fields.find((x) => x.key === k);
      expect(g?.type).toBe("number");
      expect(g?.description).toBeString();
      expect(g?.defaultValue).toBeNumber();
    }
  });

  it("resolvePrompts still returns prompts", () => {
    expect(resolvePrompts(null).backstory).toBeString();
  });
});
