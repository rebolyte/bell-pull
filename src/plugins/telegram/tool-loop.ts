import type Anthropic from "@anthropic-ai/sdk";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import * as R from "remeda";
import type { AppError } from "../../errors.ts";
import type { LLMMessageParam, LLMReply, LLMService, ToolCall } from "../../services/llm.ts";
import type { Logger } from "../../services/logger.ts";
import { type Outcome, toToolResult } from "../../domains/tools.ts";

export type LoopResult = {
  text: string | null;
  rounds: Outcome[][];
  ended: "reply" | "refusal" | "max_tokens" | "error";
  replied: boolean;
};

type LoopDeps = {
  generate: LLMService["generate"];
  runCall: (call: ToolCall) => ResultAsync<Outcome, never>;
  log: Logger;
};

type LoopParams = {
  systemPrompt: string;
  messages: LLMMessageParam[];
  tools: Anthropic.Tool[];
  maxRounds?: number;
};

type LoopState = { messages: LLMMessageParam[]; rounds: Outcome[][]; earlierText: string };

const nonEmpty = (text: string): string | null => (R.isEmpty(text.trim()) ? null : text);

const hasFailures = (rounds: Outcome[][]): boolean => rounds.flat().some((o) => o.failed > 0);

const finalText = (text: string, { rounds, earlierText }: LoopState): string | null =>
  nonEmpty(text) ?? (hasFailures(rounds) ? null : nonEmpty(earlierText));

export const runToolLoop =
  ({ generate, runCall, log }: LoopDeps) =>
  ({ systemPrompt, messages, tools, maxRounds = 4 }: LoopParams) => {
    const runLogged = (call: ToolCall): ResultAsync<Outcome, never> =>
      runCall(call).map((outcome) => {
        log.info`tool ${call.name}: ${outcome.kind}`;
        return outcome;
      });

    const runSequentially = (calls: ToolCall[]): ResultAsync<Outcome[], never> =>
      calls.reduce<ResultAsync<Outcome[], never>>(
        (acc, call) => acc.andThen((done) => runLogged(call).map((o) => [...done, o])),
        okAsync([]),
      );

    const step = (state: LoopState): ResultAsync<LoopResult, AppError> => {
      const isFinal = state.rounds.length >= maxRounds;
      const done = (
        ended: LoopResult["ended"],
        text: string | null,
        replied = false,
      ): LoopResult => ({
        text,
        rounds: state.rounds,
        ended,
        replied,
      });

      const onReply = (reply: LLMReply): ResultAsync<LoopResult, AppError> =>
        match({ reply, isFinal })
          .with({ reply: { stopReason: "refusal" } }, () => okAsync(done("refusal", null)))
          .with({ reply: { stopReason: "max_tokens", toolCalls: [P.any, ...P.array()] } }, () =>
            okAsync(done("max_tokens", null)),
          )
          .when(
            ({ reply, isFinal }) => isFinal || R.isEmpty(reply.toolCalls),
            () =>
              okAsync(done("reply", finalText(reply.text, state), nonEmpty(reply.text) !== null)),
          )
          .otherwise(() =>
            runSequentially(reply.toolCalls).andThen((outcomes) =>
              step({
                messages: [
                  ...state.messages,
                  { role: "assistant", content: reply.content },
                  { role: "user", content: outcomes.map(toToolResult) },
                ],
                rounds: [...state.rounds, outcomes],
                earlierText: nonEmpty(reply.text) ?? state.earlierText,
              }),
            ),
          );

      return generate({
        systemPrompt,
        messages: state.messages,
        tools,
        cache: true,
        ...(isFinal ? { toolChoice: { type: "none" as const } } : {}),
      })
        .andThen(onReply)
        .orElse((error) => {
          if (R.isEmpty(state.rounds)) return errAsync(error);
          log.error("LLM call failed after tools ran", { error });
          return okAsync(done("error", null));
        });
    };

    return step({ messages, rounds: [], earlierText: "" });
  };
