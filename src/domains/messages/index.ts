import { sql } from "kysely";
import type { DateTime } from "luxon";
import { Result, ResultAsync } from "neverthrow";
import {
  type CreateMessageInput,
  type Message,
  parseMessage,
  parseMessageInput,
  toInsert,
} from "./schema.ts";
import { type AppError, dbError } from "../../errors.ts";
import { formatTimestamp } from "../../utils/date.ts";
import { bindDeps } from "../../utils/bind-deps.ts";
import type { Deps } from "../../types/index.ts";
import type { LLMMessageParam } from "../../services/llm.ts";

type MessagesDeps = Deps<"config" | "db" | "log">;

const storeChatMessage =
  ({ db, log }: MessagesDeps) =>
  (input: CreateMessageInput) => {
    log.info("Storing chat message...");

    return parseMessageInput(input).asyncAndThen((parsed) =>
      ResultAsync.fromPromise(
        db.insertInto("messages").values(toInsert(parsed)).returningAll().executeTakeFirstOrThrow(),
        dbError("Failed to store message"),
      ).andThen(parseMessage),
    );
  };

const getChatHistory =
  ({ db }: MessagesDeps) =>
  ({ chatId, limit = 50, offset = 0 }: { chatId: string; limit?: number; offset?: number }) =>
    ResultAsync.fromPromise(
      db
        .selectFrom("messages")
        .selectAll()
        .where("chatId", "=", chatId)
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .limit(limit)
        .offset(offset)
        .execute(),
      dbError("Failed to get chat history"),
    ).andThen((rows) => Result.combine(rows.toReversed().map(parseMessage)));

const getMessagesSince =
  ({ db }: MessagesDeps) =>
  ({ chatId, since, limit = 100 }: { chatId: string; since: DateTime; limit?: number }) =>
    ResultAsync.fromPromise(
      db
        .selectFrom("messages")
        .selectAll()
        .where("chatId", "=", chatId)
        .where("createdAt", ">=", since.toUTC().toFormat("yyyy-MM-dd HH:mm:ss"))
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .limit(limit)
        .execute(),
      dbError("Failed to get recent messages"),
    ).andThen((rows) => Result.combine(rows.toReversed().map(parseMessage)));

const countMessages =
  ({ db }: MessagesDeps) =>
  ({ chatId }: { chatId: string }): ResultAsync<number, AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("messages")
        .select(sql<number>`count(*)`.as("total"))
        .where("chatId", "=", chatId)
        .executeTakeFirstOrThrow(),
      dbError("Failed to count messages"),
    ).map(({ total }) => total);

const mapToLLM = (
  history: Message[],
  { ensureUser = true }: { ensureUser?: boolean } = {},
): LLMMessageParam[] => {
  const mapped = history.map((msg) =>
    msg.isBot
      ? { role: "assistant" as const, content: msg.message }
      : { role: "user" as const, content: `${msg.senderName} says: ${msg.message}` },
  );
  const withHead: LLMMessageParam[] =
    mapped.at(0)?.role === "assistant"
      ? [{ role: "user", content: "[Conversation continues]" }, ...mapped]
      : mapped;
  // ensure final message isn't used to constrain/prefill model response
  return ensureUser && withHead.at(-1)?.role === "assistant"
    ? [...withHead, { role: "user", content: "[Please continue]" }]
    : withHead;
};

const formatMessagesForPrompt = (messages: Message[], timezone: string): string =>
  messages.length === 0
    ? "No recent messages."
    : messages
        .map(
          (m) =>
            `[${formatTimestamp(m.createdAt, timezone)}] ${m.isBot ? "You" : m.senderName}: ${m.message}`,
        )
        .join("\n");

export const makeMessagesDomain = (deps: MessagesDeps) => ({
  ...bindDeps(deps, { storeChatMessage, getChatHistory, getMessagesSince, countMessages }),
  mapToLLM,
  formatMessagesForPrompt,
});

export type MessagesDomain = ReturnType<typeof makeMessagesDomain>;
