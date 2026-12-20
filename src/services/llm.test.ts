import { describe, expect, it } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { testConfig } from "../../tests/fixtures/config.ts";
import {
  createMockAnthropic,
  makeMessageResponse,
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
  makeUsage,
  silentLogger,
} from "../../tests/fixtures/mocks.ts";
import { estimateCost, makeLlmService, NO_RESPONSE_MESSAGE, REFUSAL_MESSAGE } from "./llm.ts";

const user = [{ role: "user" as const, content: "hi" }];

const setup = (response: Anthropic.Message | string | Error) => {
  const mock = createMockAnthropic({ responses: [response] });
  const llm = makeLlmService(testConfig, silentLogger, { anthropic: mock.client });
  return { llm, requests: mock.requests };
};

describe("estimateCost", () => {
  it("switches Haiku 5.5 to the high rate card above 100K prompt tokens, cache tokens included", () => {
    const model = "claude-haiku-5-5";
    const usage = (extra: Partial<Anthropic.Messages.Usage>) =>
      makeUsage({ input_tokens: 50_000, output_tokens: 10_000, ...extra });

    expect(estimateCost(model, makeUsage({ input_tokens: 100_000, output_tokens: 10_000 }))).toBe(
      "$0.0150",
    );
    expect(estimateCost(model, makeUsage({ input_tokens: 100_001, output_tokens: 10_000 }))).toBe(
      "$0.0750",
    );
    expect(estimateCost(model, usage({ cache_creation_input_tokens: 50_001 }))).toBe("$0.0813");
    expect(estimateCost(model, usage({ cache_read_input_tokens: 50_001 }))).toBe("$0.0525");
  });

  it("bills cache writes at 1.25x and reads at 0.1x, or less on newer models", () => {
    const usage = makeUsage({
      input_tokens: 1_000,
      output_tokens: 0,
      cache_creation_input_tokens: 10_000,
      cache_read_input_tokens: 20_000,
    });

    expect(estimateCost("claude-sonnet-4-5", usage)).toBe("$0.0465");
    expect(estimateCost("claude-sonnet-5-5", usage)).toBe("$0.0290");
    expect(estimateCost("claude-fable-5-2", usage)).toBe("$0.1120");
  });
});

describe("LLM service", () => {
  it("sends a plain low-effort request, or the requested effort", async () => {
    const { llm, requests } = setup(
      makeMessageResponse([makeThinkingBlock(), makeTextBlock("one "), makeTextBlock("two")]),
    );

    expect((await llm.generateText({ messages: user }))._unsafeUnwrap()).toBe("one two");
    await llm.generateText({ messages: user, effort: "medium" });

    expect(requests[0]).toMatchObject({
      model: testConfig.ANTHROPIC_MODEL,
      max_tokens: testConfig.ANTHROPIC_MAX_TOKENS,
      output_config: { effort: "low" },
    });
    for (const key of ["temperature", "thinking", "cache_control", "tools", "tool_choice"]) {
      expect(requests[0]).not.toHaveProperty(key);
    }
    expect(requests[1].output_config).toEqual({ effort: "medium" });
  });

  it("answers with a fallback when the model returns only thinking, and on refusal", async () => {
    const thinking = setup(makeMessageResponse([makeThinkingBlock()]));
    expect((await thinking.llm.generateText({ messages: user }))._unsafeUnwrap()).toBe(
      NO_RESPONSE_MESSAGE,
    );

    const refused = setup(makeMessageResponse("no", { stop_reason: "refusal" }));
    expect((await refused.llm.generateText({ messages: user }))._unsafeUnwrap()).toBe(
      REFUSAL_MESSAGE,
    );
  });

  it("keeps the original blocks, extracts ordered tool calls and forwards tool options", async () => {
    const tool: Anthropic.Tool = { name: "first", input_schema: { type: "object" } };
    const content = [
      makeThinkingBlock(),
      makeTextBlock("one "),
      makeToolUseBlock("first", { x: 1 }, "t1"),
      makeTextBlock("two"),
      makeToolUseBlock("second", { y: 2 }, "t2"),
    ];
    const { llm, requests } = setup(makeMessageResponse(content, { stop_reason: "tool_use" }));

    const reply = await llm.generate({
      messages: user,
      tools: [tool],
      toolChoice: { type: "auto" },
      cache: true,
    });

    expect(reply._unsafeUnwrap()).toEqual({
      text: "one two",
      content,
      stopReason: "tool_use",
      toolCalls: [
        { id: "t1", name: "first", input: { x: 1 } },
        { id: "t2", name: "second", input: { y: 2 } },
      ],
    });
    expect(requests[0]).toMatchObject({
      tools: [tool],
      tool_choice: { type: "auto" },
      cache_control: { type: "ephemeral" },
    });
  });

  it("rejects assistant prefill before sending, and maps network failure to an llm error", async () => {
    const prefill = setup("unexpected");
    const rejected = await prefill.llm.generate({
      messages: [...user, { role: "assistant", content: "prefill" }],
    });
    expect(rejected._unsafeUnwrapErr().type).toBe("llm");
    expect(prefill.requests).toHaveLength(0);

    const { llm } = setup(new Error("boom"));
    expect((await llm.generate({ messages: user }))._unsafeUnwrapErr().type).toBe("llm");
  });

  it("routes clearToolUses to the beta endpoint with the context management edit", async () => {
    const calls: unknown[] = [];
    const client = {
      messages: {
        stream: () => {
          throw new Error("stable used");
        },
      },
      beta: {
        messages: {
          stream: (request: unknown) => {
            calls.push(request);
            return {
              finalMessage: () =>
                Promise.resolve({
                  ...makeMessageResponse("cleared"),
                  context_management: {
                    applied_edits: [
                      {
                        type: "clear_tool_uses_20250919",
                        cleared_input_tokens: 10,
                        cleared_tool_uses: 1,
                      },
                    ],
                  },
                }),
            };
          },
        },
      },
    } as unknown as Anthropic;
    const llm = makeLlmService(testConfig, silentLogger, { anthropic: client });

    const reply = await llm.generate({ messages: user, clearToolUses: true });

    expect(reply._unsafeUnwrap().text).toBe("cleared");
    expect(calls[0]).toMatchObject({
      betas: ["context-management-2025-06-27"],
      context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
      messages: user,
    });
  });

  it("uses the stable endpoint without beta params by default", async () => {
    const { llm, requests } = setup(makeMessageResponse("ok"));

    await llm.generate({ messages: user });
    await llm.generate({ messages: user, clearToolUses: false });

    for (const request of requests) {
      expect(request).not.toHaveProperty("betas");
      expect(request).not.toHaveProperty("context_management");
    }
  });
});
