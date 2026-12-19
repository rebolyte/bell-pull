import { describe, expect, it } from "bun:test";
import { extractFieldsFromSchema } from "../../services/config-schema.ts";
import { parseFormToConfig } from "../../utils/form.ts";
import { configSchema } from "./schema.ts";

describe("telegram config memory settings", () => {
  it("loads stored configs lacking the memory keys with defaults", () => {
    const c = configSchema.parse({ backstory: "b", systemPrompt: "s" });

    expect(c).toMatchObject({
      backstory: "b",
      memoryInlineThreshold: 200,
      memoryDaysBack: 7,
      memoryDaysAhead: 14,
      memoryRecentUndated: 50,
    });
  });

  it("round-trips through the dashboard form, keeping 0 and defaulting blanks", () => {
    const fields = extractFieldsFromSchema(configSchema);
    expect(fields.find((f) => f.key === "memoryDaysAhead")?.type).toBe("number");

    const parsed = configSchema.parse(
      parseFormToConfig(
        { memoryDaysAhead: "0", memoryDaysBack: "", memoryRecentUndated: "9" },
        fields,
      ),
    );

    expect(parsed).toMatchObject({
      memoryDaysAhead: 0,
      memoryDaysBack: 7,
      memoryRecentUndated: 9,
    });
  });
});
