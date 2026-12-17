import { describe, it } from "bun:test";
import { expect } from "bun:test";
import {
  estimateCost,
  makeLlmService,
  toReply,
  type LLMMessageParam,
  type LLMService,
} from "./llm.ts";
import type Anthropic from "@anthropic-ai/sdk";
import type { Logger } from "./logger.ts";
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

  describe("generateText", () => {
    const user: LLMMessageParam[] = [{ role: "user", content: "hi" }];
    const run = (
      responses: Parameters<typeof createMockAnthropic>[0],
      messages = user,
      effort?: "low" | "medium" | "high",
    ) => {
      const mockAnthropic = createMockAnthropic(responses);
      const llm = makeLlmService(testConfig, silentLogger, { anthropic: mockAnthropic.client });
      const result = llm.generateText({ messages, effort });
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

    it("sends overridden effort", async () => {
      const { mockAnthropic, result } = run({ responses: ["ok"] }, user, "medium");
      await result;
      const params = mockAnthropic.streamSpy.mock.calls[0]![0] as Record<string, unknown>;
      expect(params.output_config).toEqual({ effort: "medium" });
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

    it("logs one warn and one info on refusal", async () => {
      const calls: string[] = [];
      const log = {
        warn: () => calls.push("warn"),
        info: () => calls.push("info"),
        error: () => calls.push("error"),
        debug: () => calls.push("debug"),
      } as unknown as Logger;
      const mockAnthropic = createMockAnthropic({
        responses: [makeMessageResponse([], { stop_reason: "refusal" })],
      });
      const llm = makeLlmService(testConfig, log, { anthropic: mockAnthropic.client });
      await llm.generateText({ messages: user });
      expect(calls.toSorted()).toEqual(["info", "warn"]);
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

  describe("toReply", () => {
    it("extracts text only", () => {
      const reply = toReply(makeMessageResponse("hello"));
      expect(reply.text).toBe("hello");
      expect(reply.toolCalls).toEqual([]);
      expect(reply.stopReason).toBe("end_turn");
    });

    it("skips thinking blocks in text", () => {
      const reply = toReply(makeMessageResponse([makeThinkingBlock(), makeTextBlock("answer")]));
      expect(reply.text).toBe("answer");
    });

    it("collects tool calls in order with id, name, input", () => {
      const reply = toReply(
        makeMessageResponse(
          [
            makeTextBlock("a"),
            makeToolUseBlock("first", { x: 1 }, "t1"),
            makeTextBlock("b"),
            makeToolUseBlock("second", { y: 2 }, "t2"),
          ],
          { stop_reason: "tool_use" },
        ),
      );
      expect(reply.text).toBe("ab");
      expect(reply.toolCalls).toEqual([
        { id: "t1", name: "first", input: { x: 1 } },
        { id: "t2", name: "second", input: { y: 2 } },
      ]);
      expect(reply.stopReason).toBe("tool_use");
    });

    it("gives empty text for tool-only", () => {
      const reply = toReply(makeMessageResponse([makeToolUseBlock("t", {})]));
      expect(reply.text).toBe("");
      expect(reply.toolCalls).toHaveLength(1);
    });

    it("passes content through unchanged", () => {
      const message = makeMessageResponse([
        makeThinkingBlock("hmm"),
        makeTextBlock("x"),
        makeToolUseBlock("t", { a: 1 }),
      ]);
      expect(toReply(message).content).toEqual(message.content);
    });

    it("carries stop reason", () => {
      expect(toReply(makeMessageResponse("x", { stop_reason: "max_tokens" })).stopReason).toBe(
        "max_tokens",
      );
    });
  });

  describe("generate", () => {
    const user: LLMMessageParam[] = [{ role: "user", content: "hi" }];
    const tool: Anthropic.Tool = {
      name: "t",
      description: "d",
      input_schema: { type: "object", properties: {} },
    };
    const run = (
      responses: Parameters<typeof createMockAnthropic>[0],
      extra: Partial<Parameters<LLMService["generate"]>[0]> = {},
    ) => {
      const mockAnthropic = createMockAnthropic(responses);
      const llm = makeLlmService(testConfig, silentLogger, { anthropic: mockAnthropic.client });
      const result = llm.generate({ messages: user, ...extra });
      return { mockAnthropic, result };
    };
    const paramsOf = (m: ReturnType<typeof createMockAnthropic>) =>
      m.streamSpy.mock.calls[0]![0] as Record<string, unknown>;

    it("sends tools and tool_choice when given", async () => {
      const { mockAnthropic, result } = run(
        { responses: ["ok"] },
        { tools: [tool], toolChoice: { type: "auto" } },
      );
      await result;
      const params = paramsOf(mockAnthropic);
      expect(params.tools).toEqual([tool]);
      expect(params.tool_choice).toEqual({ type: "auto" });
    });

    it("sends top-level cache_control only when cache is set", async () => {
      const cached = run({ responses: ["ok"] }, { cache: true });
      await cached.result;
      expect(paramsOf(cached.mockAnthropic).cache_control).toEqual({ type: "ephemeral" });
      const plain = run({ responses: ["ok"] });
      await plain.result;
      expect("cache_control" in paramsOf(plain.mockAnthropic)).toBe(false);
    });

    it("omits tools and tool_choice when not given", async () => {
      const { mockAnthropic, result } = run({ responses: ["ok"] });
      await result;
      const params = paramsOf(mockAnthropic);
      expect("tools" in params).toBe(false);
      expect("tool_choice" in params).toBe(false);
    });

    it("returns refusal without apology text", async () => {
      const { result } = run({ responses: [makeMessageResponse([], { stop_reason: "refusal" })] });
      const reply = (await result)._unsafeUnwrap();
      expect(reply.stopReason).toBe("refusal");
      expect(reply.text).toBe("");
    });

    it("returns tool-only reply without fallback text", async () => {
      const response = makeMessageResponse([makeToolUseBlock("t", { a: 1 }, "t1")], {
        stop_reason: "tool_use",
      });
      const { result } = run({ responses: [response] }, { tools: [tool] });
      const reply = (await result)._unsafeUnwrap();
      expect(reply.text).toBe("");
      expect(reply.toolCalls).toEqual([{ id: "t1", name: "t", input: { a: 1 } }]);
    });

    it("errors without calling API when last message is assistant", async () => {
      const { mockAnthropic, result } = run(
        {},
        {
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "prefill" },
          ],
        },
      );
      expect((await result).isErr()).toBe(true);
      expect(mockAnthropic.streamSpy).not.toHaveBeenCalled();
    });

    it("maps API failure to llm error", async () => {
      const { result } = run({ failWith: new Error("boom") });
      const res = await result;
      expect(res._unsafeUnwrapErr().type).toBe("llm");
    });
  });
});
