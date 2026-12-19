import { type Mock, mock } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { Logger } from "../../src/services/logger.ts";

type MessageResponse = Anthropic.Messages.Message;
type StreamResponse = { finalMessage: () => Promise<MessageResponse> };
type ContentBlock = Anthropic.Messages.ContentBlock;

type StreamRequest = Omit<Anthropic.MessageCreateParams, "system" | "tools"> & {
  system?: string;
  tools?: Anthropic.Tool[];
};
type ScriptedResponse = string | MessageResponse | Error;

export type MockAnthropicOptions = {
  responses?: Array<ScriptedResponse | ((request: StreamRequest) => ScriptedResponse)>;
  failWith?: Error;
};

export const makeUsage = (
  overrides: Partial<Anthropic.Messages.Usage> = {},
): Anthropic.Messages.Usage => ({
  input_tokens: 100,
  output_tokens: 50,
  cache_creation: null,
  cache_creation_input_tokens: null,
  cache_read_input_tokens: null,
  inference_geo: null,
  output_tokens_details: null,
  server_tool_use: null,
  service_tier: null,
  speed: null,
  ...overrides,
});

export const makeTextBlock = (text: string): ContentBlock => ({
  type: "text",
  text,
  citations: null,
});

export const makeToolUseBlock = (
  name: string,
  input: unknown,
  id = `toolu_${name}`,
): ContentBlock => ({
  type: "tool_use",
  id,
  name,
  input,
  caller: { type: "direct" },
});

export const makeThinkingBlock = (thinking = "", signature = "sig"): ContentBlock => ({
  type: "thinking",
  thinking,
  signature,
});

export const makeMessageResponse = (
  content: string | ContentBlock[],
  overrides: Partial<MessageResponse> = {},
): MessageResponse => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-haiku-5-5",
  container: null,
  diagnostics: null,
  stop_details: null,
  stop_reason: "end_turn",
  stop_sequence: null,
  content: typeof content === "string" ? [makeTextBlock(content)] : content,
  usage: makeUsage(),
  ...overrides,
});

export const createMockAnthropic = (opts: MockAnthropicOptions = {}) => {
  const responses = opts.responses ?? ["Default mock response"];
  const requests: StreamRequest[] = [];

  const streamImpl = (request: StreamRequest): StreamResponse => {
    requests.push(request);
    if (opts.failWith) {
      return { finalMessage: () => Promise.reject(opts.failWith) };
    }
    const step = responses[requests.length - 1] ?? responses.at(-1)!;
    const next = typeof step === "function" ? step(request) : step;
    return {
      finalMessage: () =>
        next instanceof Error
          ? Promise.reject(next)
          : Promise.resolve(typeof next === "string" ? makeMessageResponse(next) : next),
    };
  };

  // Wrap in spy to track calls
  const streamSpy = mock(streamImpl);

  return {
    client: {
      messages: {
        stream: streamSpy,
      },
    } as unknown as Anthropic,
    streamSpy,
    requests,
    getCallCount: () => requests.length,
  };
};

export type MockTelegramApiOptions = {
  failWith?: Error;
};

export type MockTelegramApi = {
  sendMessage: Mock<
    (chatId: string, text: string, opts?: unknown) => Promise<{ message_id: number }>
  >;
  sent: Array<{ chatId: string; text: string }>;
};

export const createMockTelegramApi = (opts: MockTelegramApiOptions = {}): MockTelegramApi => {
  const sent: Array<{ chatId: string; text: string }> = [];
  const sendMessage = mock((chatId: string, text: string, _opts?: unknown) => {
    if (opts.failWith) {
      return Promise.reject(opts.failWith);
    }
    sent.push({ chatId, text });
    return Promise.resolve({ message_id: sent.length });
  });

  return { sendMessage, sent };
};

export const silentLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
} as unknown as Logger;

export type MockGrammyContextOptions = {
  chatId?: number;
  userId?: number;
  username?: string;
  firstName?: string;
  text?: string;
  match?: string;
};

export const createMockGrammyContext = (
  mockApi: MockTelegramApi,
  opts: MockGrammyContextOptions = {},
) => {
  const chatId = opts.chatId ?? 123;
  const userId = opts.userId ?? 456;

  return {
    chat: { id: chatId, type: "private" },
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      from: {
        id: userId,
        is_bot: false,
        username: opts.username,
        first_name: opts.firstName ?? "TestUser",
      },
      text: opts.text ?? "Hello",
    },
    api: mockApi,
    match: opts?.match ?? (opts?.text?.startsWith("/") ? opts.text : "/start"),
  };
};
