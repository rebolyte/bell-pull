import { describe, it } from "bun:test";
import { expect } from "bun:test";
import { estimateCost, makeLlmService } from "./llm.ts";
import type Anthropic from "@anthropic-ai/sdk";
import { testConfig } from "../../tests/fixtures/config.ts";
import {
  createMockAnthropic,
  makeMessageResponse,
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
  makeUsage as makeFixtureUsage,
  silentLogger,
} from "../../tests/fixtures/mocks.ts";

const makeUsage = (input: number, output: number, extra: Partial<Anthropic.Messages.Usage> = {}) =>
  makeFixtureUsage({ input_tokens: input, output_tokens: output, ...extra });

const FALLBACK =
  "I'm sorry, but I wasn't able to generate a response. Perhaps we could try again shortly?";

describe("LLM", () => {
  describe("estimateCost", () => {
    it("calculates sonnet-4-5 correctly", () => {
      // 50K input @ $3/MTok + 2K output @ $15/MTok = $0.15 + $0.03 = $0.18
      expect(estimateCost("claude-sonnet-4-5-20250514", makeUsage(50_000, 2_000))).toBe("$0.1800");
    });

    it("calculates haiku-3-5 correctly", () => {
      // 100K input @ $0.80/MTok + 10K output @ $4/MTok = $0.08 + $0.04 = $0.12
      expect(estimateCost("claude-haiku-3-5-20241022", makeUsage(100_000, 10_000))).toBe("$0.1200");
    });

    it("calculates opus-4-5 correctly", () => {
      // 10K input @ $5/MTok + 4K output @ $25/MTok = $0.05 + $0.10 = $0.15
      expect(estimateCost("claude-opus-4-5-20250514", makeUsage(10_000, 4_000))).toBe("$0.1500");
    });

    it("falls back to sonnet pricing for unknown models", () => {
      // 50K input @ $3/MTok + 2K output @ $15/MTok = $0.18
      expect(estimateCost("claude-unknown-model", makeUsage(50_000, 2_000))).toBe("$0.1800");
    });

    it("shows small haiku costs", () => {
      // 1089 input @ $0.80/MTok + 423 output @ $4/MTok
      expect(estimateCost("claude-haiku-3-5-20241022", makeUsage(1089, 423))).toBe("$0.0026");
    });
  });

  describe("estimateCost haiku-5-5", () => {
    const model = "claude-haiku-5-5";

    it("uses low card at or below 100K prompt tokens", () => {
      expect(estimateCost(model, makeUsage(100_000, 10_000))).toBe("$0.0150");
    });

    it("uses high card above 100K prompt tokens", () => {
      expect(estimateCost(model, makeUsage(100_001, 10_000))).toBe("$0.0750");
    });

    it("counts cache creation tokens toward prompt size", () => {
      const usage = makeUsage(50_000, 10_000, { cache_creation_input_tokens: 50_001 });
      expect(estimateCost(model, usage)).toBe("$0.0813");
    });

    it("bills cache writes at 1.25x and reads at 0.1x", () => {
      const usage = makeUsage(1_000, 0, {
        cache_creation_input_tokens: 10_000,
        cache_read_input_tokens: 20_000,
      });
      expect(estimateCost("claude-sonnet-4-5", usage)).toBe("$0.0465");
    });

    it("counts cache read tokens toward prompt size", () => {
      const usage = makeUsage(50_000, 10_000, { cache_read_input_tokens: 50_000 });
      expect(estimateCost(model, usage)).toBe("$0.0105");
      const over = makeUsage(50_000, 10_000, { cache_read_input_tokens: 50_001 });
      expect(estimateCost(model, over)).toBe("$0.0525");
    });

    it("tolerates absent cache fields", () => {
      const usage = { input_tokens: 1000, output_tokens: 1000 } as Anthropic.Messages.Usage;
      expect(estimateCost(model, usage)).toBe("$0.0006");
    });
  });

  const user = [{ role: "user" as const, content: "hi" }];
  const setup = (response: Anthropic.Message | string | Error) => {
    const mock = createMockAnthropic({ responses: [response] });
    const llm = makeLlmService(testConfig, silentLogger, { anthropic: mock.client });
    return { llm, requests: mock.requests };
  };

  describe("generateText", () => {
    it("joins text blocks and sends a plain request with low effort by default", async () => {
      const { llm, requests } = setup(
        makeMessageResponse([makeThinkingBlock(), makeTextBlock("one "), makeTextBlock("two")]),
      );
      expect((await llm.generateText({ messages: user }))._unsafeUnwrap()).toBe("one two");
      expect(requests[0]).toMatchObject({
        model: testConfig.ANTHROPIC_MODEL,
        max_tokens: testConfig.ANTHROPIC_MAX_TOKENS,
        output_config: { effort: "low" },
      });
      for (const key of ["temperature", "thinking", "cache_control", "tools", "tool_choice"]) {
        expect(requests[0]).not.toHaveProperty(key);
      }
    });

    it("uses the requested effort", async () => {
      const { llm, requests } = setup("ok");
      await llm.generateText({ messages: user, effort: "medium" });
      expect(requests[0].output_config).toEqual({ effort: "medium" });
    });

    it("falls back when the model only returns thinking", async () => {
      const { llm } = setup(makeMessageResponse([makeThinkingBlock()]));
      expect((await llm.generateText({ messages: user }))._unsafeUnwrap()).toBe(FALLBACK);
    });

    it("replaces refused text with the refusal message", async () => {
      const { llm } = setup(makeMessageResponse("no", { stop_reason: "refusal" }));
      expect((await llm.generateText({ messages: user }))._unsafeUnwrap()).toBe(
        "I apologize, but I can't do that.",
      );
    });
  });

  describe("generate", () => {
    it("preserves the original blocks and extracts ordered tool calls", async () => {
      const content = [
        makeThinkingBlock(),
        makeTextBlock("one "),
        makeToolUseBlock("first", { x: 1 }, "t1"),
        makeTextBlock("two"),
        makeToolUseBlock("second", { y: 2 }, "t2"),
      ];
      const { llm } = setup(makeMessageResponse(content, { stop_reason: "tool_use" }));
      const reply = (await llm.generate({ messages: user }))._unsafeUnwrap();
      expect(reply).toEqual({
        text: "one two",
        content,
        stopReason: "tool_use",
        toolCalls: [
          { id: "t1", name: "first", input: { x: 1 } },
          { id: "t2", name: "second", input: { y: 2 } },
        ],
      });
    });

    it("returns a tool-only reply without fallback text", async () => {
      const tool: Anthropic.Tool = { name: "t", input_schema: { type: "object" } };
      const { llm, requests } = setup(
        makeMessageResponse([makeToolUseBlock("t", {}, "t1")], { stop_reason: "tool_use" }),
      );
      const reply = await llm.generate({
        messages: user,
        tools: [tool],
        toolChoice: { type: "auto" },
        cache: true,
      });
      expect(reply._unsafeUnwrap().text).toBe("");
      expect(requests[0]).toMatchObject({
        tools: [tool],
        tool_choice: { type: "auto" },
        cache_control: { type: "ephemeral" },
      });
    });

    it("rejects assistant prefill before sending a request", async () => {
      const { llm, requests } = setup("unexpected");
      const reply = await llm.generate({
        messages: [...user, { role: "assistant", content: "prefill" }],
      });
      expect(reply._unsafeUnwrapErr().type).toBe("llm");
      expect(requests).toHaveLength(0);
    });

    it("maps network failure to an llm error", async () => {
      const { llm } = setup(new Error("boom"));
      expect((await llm.generate({ messages: user }))._unsafeUnwrapErr().type).toBe("llm");
    });
  });
});
