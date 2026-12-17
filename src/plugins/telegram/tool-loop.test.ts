import { describe, expect, it } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { appError, type AppError } from "../../errors.ts";
import type { LLMReply, LLMService, ToolCall } from "../../services/llm.ts";
import type { Outcome } from "../../domains/tools.ts";
import {
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
} from "../../../tests/fixtures/mocks.ts";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import { runToolLoop } from "./tool-loop.ts";

type GenerateParams = Parameters<LLMService["generate"]>[0];

const reply = ({
  text = "",
  calls = [],
  stop,
}: {
  text?: string;
  calls?: { id: string; name: string }[];
  stop?: Anthropic.StopReason;
}): LLMReply => ({
  text,
  toolCalls: calls.map((c) => ({ ...c, input: {} })),
  stopReason: stop ?? (calls.length > 0 ? "tool_use" : "end_turn"),
  content: [
    makeThinkingBlock("hmm"),
    ...(text ? [makeTextBlock(text)] : []),
    ...calls.map((c) => makeToolUseBlock(c.name, {}, c.id)),
  ],
});

const outcome = (call: ToolCall, changed = 1, failed = 0): Outcome =>
  failed > 0 && changed === 0
    ? { kind: "failed", call, error: "boom", failed }
    : { kind: "done", call, summary: `ok ${call.id}`, changed, failed };

const setup = ({
  script,
  run = (call) => outcome(call),
  maxRounds,
}: {
  script: (LLMReply | AppError)[];
  run?: (call: ToolCall) => Outcome;
  maxRounds?: number;
}) => {
  const requests: GenerateParams[] = [];
  const ran: string[] = [];
  const generate = (params: GenerateParams): ResultAsync<LLMReply, AppError> => {
    requests.push(params);
    const next = script[requests.length - 1] ?? script.at(-1)!;
    return "type" in next ? errAsync(next) : okAsync(next);
  };
  const loop = runToolLoop({
    generate: generate as LLMService["generate"],
    runCall: (call) => {
      ran.push(call.id);
      return okAsync(run(call));
    },
    log: silentLogger,
  });
  const go = () =>
    loop({
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "t", input_schema: { type: "object" } }],
      maxRounds,
    });
  return { go, requests, ran };
};

const call = (id: string, name = "create_memories") => ({ id, name });

describe("runToolLoop", () => {
  it("returns a plain reply in one cached call", async () => {
    const { go, requests } = setup({ script: [reply({ text: "hello" })] });
    expect((await go())._unsafeUnwrap()).toEqual({
      text: "hello",
      rounds: [],
      ended: "reply",
      replied: true,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.cache).toBe(true);
    expect(requests[0]!.toolChoice).toBeUndefined();
  });

  it("runs calls in order, threads one user message, then replies", async () => {
    const first = reply({ text: "noting", calls: [call("a"), call("b", "record_metrics")] });
    const { go, requests, ran } = setup({ script: [first, reply({ text: "done" })] });
    const result = (await go())._unsafeUnwrap();
    expect(result.text).toBe("done");
    expect(result.rounds.map((r) => r.map((o) => o.call.id))).toEqual([["a", "b"]]);
    expect(ran).toEqual(["a", "b"]);
    const second = requests[1]!.messages;
    expect(second).toHaveLength(3);
    expect(second[1]).toEqual({ role: "assistant", content: first.content });
    expect(second[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "a", content: "ok a" },
        { type: "tool_result", tool_use_id: "b", content: "ok b" },
      ],
    });
    expect(requests[0]!.messages).toHaveLength(1);
  });

  it("passes identical systemPrompt and tools every call", async () => {
    const { go, requests } = setup({
      script: [reply({ calls: [call("a")] }), reply({ calls: [call("b")] }), reply({ text: "x" })],
    });
    await go();
    expect(requests).toHaveLength(3);
    expect(new Set(requests.map((r) => r.systemPrompt))).toEqual(new Set(["sys"]));
    expect(requests.every((r) => r.tools === requests[0]!.tools)).toBe(true);
  });

  it("stops on refusal without running calls", async () => {
    const { go, ran } = setup({
      script: [reply({ calls: [call("a")], stop: "refusal" })],
    });
    expect((await go())._unsafeUnwrap()).toEqual({
      text: null,
      rounds: [],
      ended: "refusal",
      replied: false,
    });
    expect(ran).toEqual([]);
  });

  it("stops on max_tokens with tool calls without running them", async () => {
    const { go, ran } = setup({
      script: [reply({ text: "partial", calls: [call("a")], stop: "max_tokens" })],
    });
    expect((await go())._unsafeUnwrap()).toEqual({
      text: null,
      rounds: [],
      ended: "max_tokens",
      replied: false,
    });
    expect(ran).toEqual([]);
  });

  it("treats max_tokens text without calls as a reply", async () => {
    const { go } = setup({ script: [reply({ text: "long", stop: "max_tokens" })] });
    expect((await go())._unsafeUnwrap()).toMatchObject({ text: "long", ended: "reply" });
  });

  it("forces a final call without tool use after maxRounds", async () => {
    const { go, requests, ran } = setup({
      script: [
        reply({ calls: [call("a")] }),
        reply({ calls: [call("b")] }),
        reply({ text: "wrapping up", calls: [call("c")] }),
      ],
      maxRounds: 2,
    });
    const result = (await go())._unsafeUnwrap();
    expect(requests).toHaveLength(3);
    expect(requests[2]!.toolChoice).toEqual({ type: "none" });
    expect(requests[1]!.toolChoice).toBeUndefined();
    expect(requests[2]!.tools).toBe(requests[0]!.tools);
    expect(ran).toEqual(["a", "b"]);
    expect(result).toMatchObject({ text: "wrapping up", ended: "reply" });
    expect(result.rounds).toHaveLength(2);
  });

  it("errors when the first call fails", async () => {
    const { go } = setup({ script: [appError("llm", "down")] });
    expect((await go())._unsafeUnwrapErr().type).toBe("llm");
  });

  it("returns ended error with rounds when a later call fails", async () => {
    const { go } = setup({
      script: [reply({ text: "ok", calls: [call("a")] }), appError("llm", "down")],
    });
    const result = (await go())._unsafeUnwrap();
    expect(result).toMatchObject({ text: null, ended: "error" });
    expect(result.rounds).toHaveLength(1);
  });

  it("falls back to earlier text when final text is empty", async () => {
    const { go } = setup({
      script: [reply({ text: "Noted, sir.", calls: [call("a")] }), reply({ text: "" })],
    });
    expect((await go())._unsafeUnwrap()).toMatchObject({ text: "Noted, sir.", replied: false });
  });

  it("does not fall back to earlier text after a failure", async () => {
    const { go } = setup({
      script: [reply({ text: "Noted, sir.", calls: [call("a")] }), reply({ text: "" })],
      run: (c) => outcome(c, 0, 1),
    });
    expect((await go())._unsafeUnwrap().text).toBeNull();
  });

  it("gives null text when nothing was ever said", async () => {
    const { go } = setup({ script: [reply({ text: "" })] });
    expect((await go())._unsafeUnwrap()).toMatchObject({ text: null, ended: "reply" });
  });
});
