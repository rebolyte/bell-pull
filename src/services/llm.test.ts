import { describe, it } from "bun:test";
import { expect } from "bun:test";
import { estimateCost, generateText, type LLMMessageParam } from "./llm.ts";
import type Anthropic from "@anthropic-ai/sdk";
import { testConfig } from "../../tests/fixtures/config.ts";
import {
  createMockAnthropic,
  makeMessageResponse,
  makeTextBlock,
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
      expect(estimateCost(model, usage)).toBe("$0.0500");
    });

    it("counts cache read tokens toward prompt size", () => {
      const usage = makeUsage(50_000, 10_000, { cache_read_input_tokens: 50_000 });
      expect(estimateCost(model, usage)).toBe("$0.0100");
      const over = makeUsage(50_000, 10_000, { cache_read_input_tokens: 50_001 });
      expect(estimateCost(model, over)).toBe("$0.0500");
    });

    it("tolerates absent cache fields", () => {
      const usage = { input_tokens: 1000, output_tokens: 1000 } as Anthropic.Messages.Usage;
      expect(estimateCost(model, usage)).toBe("$0.0006");
    });
  });

  describe("generateText", () => {
    const user: LLMMessageParam[] = [{ role: "user", content: "hi" }];
    const run = (responses: Parameters<typeof createMockAnthropic>[0], messages = user) => {
      const mockAnthropic = createMockAnthropic(responses);
      const result = generateText({
        config: testConfig,
        anthropic: mockAnthropic.client,
        log: silentLogger,
      })({ messages });
      return { mockAnthropic, result };
    };

    it("sends expected request shape", async () => {
      const { mockAnthropic, result } = run({ responses: ["ok"] });
      expect((await result)._unsafeUnwrap()).toBe("ok");
      const params = mockAnthropic.streamSpy.mock.calls[0]![0] as Record<string, unknown>;
      expect(params.model).toBe("claude-haiku-5-5");
      expect(params.output_config).toEqual({ effort: "low" });
      expect("temperature" in params).toBe(false);
      expect("thinking" in params).toBe(false);
    });

    it("skips leading thinking block", async () => {
      const response = makeMessageResponse([
        { type: "thinking", thinking: "", signature: "sig" },
        makeTextBlock("answer"),
      ]);
      const { result } = run({ responses: [response] });
      expect((await result)._unsafeUnwrap()).toBe("answer");
    });

    it("joins multiple text blocks", async () => {
      const response = makeMessageResponse([makeTextBlock("one "), makeTextBlock("two")]);
      const { result } = run({ responses: [response] });
      expect((await result)._unsafeUnwrap()).toBe("one two");
    });

    it("falls back when no text blocks", async () => {
      const response = makeMessageResponse([{ type: "thinking", thinking: "", signature: "sig" }]);
      const { result } = run({ responses: [response] });
      expect((await result)._unsafeUnwrap()).toBe(FALLBACK);
    });

    it("falls back on empty content", async () => {
      const { result } = run({ responses: [makeMessageResponse([])] });
      expect((await result)._unsafeUnwrap()).toBe(FALLBACK);
    });

    it("returns refusal message", async () => {
      const response = makeMessageResponse("no", { stop_reason: "refusal" });
      const { result } = run({ responses: [response] });
      expect((await result)._unsafeUnwrap()).toBe("I apologize, but I can't do that.");
    });

    it("errors without calling API when last message is assistant", async () => {
      const { mockAnthropic, result } = run({}, [
        { role: "user", content: "hi" },
        { role: "assistant", content: "prefill" },
      ]);
      const res = await result;
      expect(res.isErr()).toBe(true);
      expect(mockAnthropic.streamSpy).not.toHaveBeenCalled();
    });
  });
});
