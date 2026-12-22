import { Result } from "neverthrow";
import * as z from "zod";
import type { LLMMessageParam, LLMTextRequest } from "../../services/llm.ts";
import { parseToResult } from "../../utils/validate.ts";

// TODO we may also want to do kysely's helper here or in db service
// type Message = Selectable<MessagesTable>;

const parseContext = Result.fromThrowable(JSON.parse, () => null);

const toContext = (raw: string | null): LLMMessageParam[] | null => {
  if (raw === null) return null;
  const parsed = parseContext(raw);
  return parsed.isOk() && Array.isArray(parsed.value) ? parsed.value : null;
};

export const MessageSchema = z.object({
  id: z.number(),
  chatId: z.string(),
  senderId: z.string(),
  senderName: z.string(),
  isBot: z.number().transform((v) => v === 1),
  message: z.string(),
  llmContext: z.string().nullable().transform(toContext),
  createdAt: z.string(),
});

export const CreateMessageInputSchema = z.object({
  chatId: z.string().min(1),
  senderId: z.string().min(1),
  senderName: z.string().min(1),
  message: z.string().min(1).max(4000),
  isBot: z.boolean().default(false),
  llmContext: z.custom<LLMMessageParam[]>((v) => Array.isArray(v)).optional(),
  llmRequest: z.custom<LLMTextRequest>((v) => typeof v === "object" && v !== null).optional(),
});

export type Message = z.output<typeof MessageSchema>;
export type CreateMessageInput = z.input<typeof CreateMessageInputSchema>;

export const parseMessage = parseToResult(MessageSchema);
export const parseMessageInput = parseToResult(CreateMessageInputSchema);

export const toInsert = (msg: z.output<typeof CreateMessageInputSchema>) => ({
  chatId: msg.chatId,
  senderId: msg.senderId,
  senderName: msg.senderName,
  isBot: msg.isBot ? 1 : 0,
  message: msg.message,
  llmContext: msg.llmContext?.length ? JSON.stringify(msg.llmContext) : null,
  llmRequest: msg.llmRequest ? JSON.stringify(msg.llmRequest) : null,
});
