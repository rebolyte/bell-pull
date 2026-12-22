import Anthropic from "@anthropic-ai/sdk";
import { errAsync, ResultAsync } from "neverthrow";
import * as R from "remeda";
import type { AppConfig } from "./config.ts";
import type { Logger } from "./logger.ts";
import { type AppError, appError, llmError } from "../errors.ts";

export type LLMMessageParam = Anthropic.MessageParam;

export type LLMEffort = "low" | "medium" | "high";

export type LLMTextRequest = {
  messages: LLMMessageParam[];
  systemPrompt?: string;
  effort?: LLMEffort;
};

type LlmDeps = {
  config: AppConfig;
  anthropic: Anthropic;
  log: Logger;
  systemPrompt?: string;
};

export const MODELS = [
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-fable-5-2",
];

type RateCard = {
  maxPromptTokens: number;
  input: number;
  output: number;
  cacheReadMultiplier?: number;
};

const flat = (input: number, output: number, cacheReadMultiplier?: number): RateCard[] => [
  { maxPromptTokens: Infinity, input, output, cacheReadMultiplier },
];

// https://platform.claude.com/docs/en/about-claude/pricing
const MODEL_RATES: Record<string, RateCard[]> = {
  "haiku-5-5": [
    { maxPromptTokens: 100_000, input: 0.1, output: 0.5 },
    { maxPromptTokens: Infinity, input: 0.5, output: 2.5 },
  ],
  "sonnet-5-5": flat(2, 10, 0.05),
  "opus-5-5": flat(4, 20, 0.05),
  "fable-5-2": flat(8, 40, 0.025),
  "opus-4-5": flat(5, 25),
  "opus-4-1": flat(15, 75),
  "opus-4-0": flat(15, 75),
  "sonnet-4-5": flat(3, 15),
  "sonnet-4-0": flat(3, 15),
  "sonnet-3-7": flat(3, 15),
  "haiku-4-5": flat(1, 5),
  "haiku-3-5": flat(0.8, 4),
  "opus-3": flat(15, 75),
  "haiku-3": flat(0.25, 1.25),
};

const DEFAULT_CARDS = flat(3, 15); // default to sonnet pricing

const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

const promptTokens = (usage: Anthropic.Messages.Usage): number =>
  usage.input_tokens +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0);

const getRates = (model: string, prompt: number): RateCard => {
  const cards =
    Object.entries(MODEL_RATES).find(([key]) => model.includes(key))?.[1] ?? DEFAULT_CARDS;
  return cards.find((c) => prompt <= c.maxPromptTokens) ?? cards.at(-1)!;
};

export const estimateCost = (
  model: Anthropic.Messages.Model,
  usage: Anthropic.Messages.Usage,
): string => {
  const rates = getRates(model, promptTokens(usage));
  const inputTokens =
    usage.input_tokens +
    (usage.cache_creation_input_tokens ?? 0) * CACHE_WRITE_MULTIPLIER +
    (usage.cache_read_input_tokens ?? 0) * (rates.cacheReadMultiplier ?? CACHE_READ_MULTIPLIER);
  const cost =
    (inputTokens / 1_000_000) * rates.input + (usage.output_tokens / 1_000_000) * rates.output;
  return `$${cost.toFixed(4)}`;
};

export type ToolCall = { id: string; name: string; input: unknown };

export type LLMReply = {
  text: string;
  toolCalls: ToolCall[];
  stopReason: Anthropic.StopReason | null;
  content: Anthropic.ContentBlock[];
};

export const toReply = (message: Anthropic.Message): LLMReply => ({
  text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
  toolCalls: message.content.flatMap((block) =>
    block.type === "tool_use" ? [{ id: block.id, name: block.name, input: block.input }] : [],
  ),
  stopReason: message.stop_reason,
  content: message.content,
});

const generate =
  ({ config, anthropic, log, systemPrompt }: LlmDeps) =>
  ({
    messages,
    systemPrompt: systemPromptOverride,
    tools,
    toolChoice,
    effort = "low",
    cache = false,
  }: {
    messages: LLMMessageParam[];
    systemPrompt?: string;
    effort?: LLMEffort;
    tools?: Anthropic.Tool[];
    toolChoice?: Anthropic.ToolChoice;
    cache?: boolean;
  }): ResultAsync<LLMReply, AppError> => {
    if (!R.isEmpty(messages) && messages.at(-1)?.role === "assistant") {
      return errAsync(
        appError("llm", "Last message is from assistant; prefill is not supported by this model"),
      );
    }

    return ResultAsync.fromPromise(
      anthropic.messages
        .stream({
          model: config.ANTHROPIC_MODEL,
          max_tokens: config.ANTHROPIC_MAX_TOKENS,
          output_config: { effort },
          messages,
          ...(systemPromptOverride || systemPrompt
            ? { system: systemPromptOverride || systemPrompt }
            : {}),
          ...(tools ? { tools } : {}),
          ...(toolChoice ? { tool_choice: toolChoice } : {}),
          ...(cache ? { cache_control: { type: "ephemeral" as const } } : {}),
          // Server-side context editing: clears old tool results, keeps the tool_use calls.
          // Bring back if chat history grows large (watch usage.input_tokens); today the
          // 50-message window and 4000-char tool result cap keep it small. Requires
          // anthropic.beta.messages.stream with betas: ["context-management-2025-06-27"].
          // ...(clearToolUses
          //   ? { context_management: { edits: [{ type: "clear_tool_uses_20250919" }] } }
          //   : {}),
        })
        .finalMessage(),
      llmError("Claude API call failed"),
    ).map((response) => {
      if (response.stop_reason === "refusal") {
        log.warn`LLM refused to generate ${{ stop_details: response.stop_details }}`;
      }

      log.info`usage: ${{
        ...response.usage,
        cost: estimateCost(config.ANTHROPIC_MODEL, response.usage),
      }}`;

      return toReply(response);
    });
  };

type Generate = ReturnType<typeof generate>;

export const REFUSAL_MESSAGE = "I apologize, but I can't do that.";

export const NO_RESPONSE_MESSAGE =
  "I'm sorry, but I wasn't able to generate a response. Perhaps we could try again shortly?";

const generateText =
  ({ generate, log }: { generate: Generate; log: Logger }) =>
  (params: LLMTextRequest): ResultAsync<string, AppError> =>
    generate(params).map((reply) => {
      if (reply.stopReason === "refusal") {
        return REFUSAL_MESSAGE;
      }

      if (R.isEmpty(reply.text)) {
        log.warn`LLM returned no text ${{ content: reply.content }}`;
        return NO_RESPONSE_MESSAGE;
      }

      return reply.text;
    });

export const makeLlmService = (
  config: AppConfig,
  log: Logger,
  opts: { anthropic?: Anthropic; systemPrompt?: string } = {},
) => {
  const deps: LlmDeps = {
    config,
    anthropic: opts.anthropic ?? new Anthropic({ apiKey: config.ANTHROPIC_API_KEY }),
    log,
    systemPrompt: opts.systemPrompt,
  };

  const boundGenerate = generate(deps);

  return {
    generate: boundGenerate,
    generateText: generateText({ generate: boundGenerate, log }),
  };
};

export type LLMService = ReturnType<typeof makeLlmService>;
