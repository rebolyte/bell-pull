import type { ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import * as R from "remeda";
import * as z from "zod";
import {
  defineTool,
  type ItemResult,
  makeParser,
  type Outcome,
  recoverDbError,
  runParsed,
  settle,
  type ToolAction,
  type ToolContext,
} from "../tools.ts";
import type { ToolCall } from "../../services/llm.ts";
import type { Logger } from "../../services/logger.ts";
import type { MemoryDomain } from "./index.ts";

const dateField = z.iso.date();

const memoryDate = dateField
  .nullable()
  .optional()
  .describe(
    "Actual date of the event (yyyy-MM-dd), not a reminder date in advance. If the year is missing, use the next upcoming occurrence unless it is clearly in the past. Set a date whenever one is given or can be inferred. Omit or null if undated.",
  );

const searchInput = z
  .strictObject({
    query: z.string().min(1).optional().describe("Keywords to match against memory text and tags"),
    from: dateField.optional().describe("Earliest memory date, inclusive (yyyy-MM-dd)"),
    to: dateField.optional().describe("Latest memory date, inclusive (yyyy-MM-dd)"),
    limit: z.int().optional().describe("Maximum results, default 20, at most 50"),
  })
  .refine((i) => i.query !== undefined || i.from !== undefined || i.to !== undefined, {
    message: "provide at least one of query, from, to",
  });

const createInput = z.strictObject({
  memories: z
    .array(
      z.strictObject({
        text: z
          .string()
          .min(1)
          .describe(
            "One short sentence with all the important details. Put any time of day here, not in date.",
          ),
        date: memoryDate,
        tags: z.array(z.string()).optional(),
      }),
    )
    .min(1),
});

const editInput = z.strictObject({
  edits: z
    .array(
      z
        .strictObject({
          id: z.int().describe('Memory id, the n in "[ID: n]"'),
          text: z
            .string()
            .min(1)
            .optional()
            .describe(
              "Replacement text for the whole memory: text only, without the [ID] or [tags] markers",
            ),
          date: memoryDate.describe(
            "New date (yyyy-MM-dd); null makes the memory undated; omit to leave the date unchanged",
          ),
        })
        .refine((e) => e.text !== undefined || e.date !== undefined, {
          message: "each edit needs text or date",
        }),
    )
    .min(1),
});

const deleteInput = z.strictObject({
  ids: z.array(z.int().describe('Memory id, the n in "[ID: n]"')).min(1),
});

export const memoryToolSchemas = {
  search_memories: searchInput,
  create_memories: createInput,
  edit_memories: editInput,
  delete_memories: deleteInput,
};

export type MemoryToolAction = ToolAction<typeof memoryToolSchemas>;

export const memoryToolDescriptions = {
  search_memories:
    "Search stored memories by keywords and/or a date range. Call this before saying you don't know or don't remember something, before editing or deleting a memory that isn't in the memory list you were given, and to look at date ranges that aren't listed. Results show each memory with its \"[ID: n]\". Provide at least one of query, from, to.",
  create_memories:
    "Save new memories. Call whenever the user shares something worth remembering in future conversations (events, plans, preferences, facts about their life). Memories are the only way you remember between conversations, so only tell the user something is noted if this call reports it saved. Don't save what is already stored in the memory list; memories already stored are reported back and not saved again. One short sentence per memory, with all the important details.",
  edit_memories:
    'Change the text or date of existing memories. Call when the user corrects or updates something already stored. Use the id from "[ID: n]" in the memory list or a search_memories result; if the memory isn\'t listed, search first. Each edit needs text or date.',
  delete_memories:
    'Delete memories by id. Call only when the user asks you to forget or remove something. Use the ids from "[ID: n]" in the memory list or a search_memories result; if the memory isn\'t listed, search first.',
};

export const memoryTools = R.keys(memoryToolSchemas).map((name) =>
  defineTool(name, memoryToolDescriptions[name], memoryToolSchemas[name]),
);

export const parseMemoryCall = makeParser(memoryToolSchemas);

export type MemoryToolFns = Pick<
  MemoryDomain,
  | "createMemories"
  | "editMemories"
  | "deleteMemories"
  | "searchMemories"
  | "formatMemoriesForPrompt"
> & { log: Logger };

export type MemoryToolDeps = MemoryToolFns & { ctx: ToolContext };

const createLine = (m: { id: number; text: string; date: string | null }): string =>
  `saved #${m.id}: ${m.date ? `${m.date} ` : ""}${m.text}`;

const executeMemoryTool =
  ({ ctx, ...fns }: MemoryToolDeps) =>
  (call: ToolCall, action: MemoryToolAction): ResultAsync<Outcome, never> =>
    match(action)
      .with({ name: "search_memories" }, ({ input }) =>
        fns
          .searchMemories(input)
          .map(
            (memories): Outcome => ({
              kind: "done",
              call,
              summary: R.isEmpty(memories)
                ? "No memories matched."
                : fns.formatMemoriesForPrompt(memories),
              changed: 0,
              failed: 0,
            }),
          )
          .orElse(recoverDbError(fns.log, call, 1, "database error, search failed")),
      )
      .with({ name: "create_memories" }, ({ input }) =>
        fns
          .createMemories(input.memories, ctx.pluginConfig)
          .map(({ saved, skipped }) =>
            settle(call, [
              ...saved.map((m): ItemResult => ({ line: createLine(m), status: "changed" })),
              ...skipped.map(
                (m): ItemResult => ({
                  line: `already stored, not saved again: ${m.text}`,
                  status: "unchanged",
                }),
              ),
            ]),
          )
          .orElse(
            recoverDbError(
              fns.log,
              call,
              input.memories.length,
              "database error, nothing was saved",
            ),
          ),
      )
      .with({ name: "edit_memories" }, ({ input }) =>
        fns
          .editMemories(input.edits)
          .map((results) =>
            settle(
              call,
              results.map(
                (r): ItemResult =>
                  match(r.status)
                    .with("updated", () => ({
                      line: `updated #${r.id}`,
                      status: "changed" as const,
                    }))
                    .with("not_found", () => ({
                      line: `not found: #${r.id}`,
                      status: "failed" as const,
                    }))
                    .with("failed", () => ({
                      line: `could not update #${r.id}`,
                      status: "failed" as const,
                    }))
                    .exhaustive(),
              ),
            ),
          )
          .orElse(
            recoverDbError(
              fns.log,
              call,
              input.edits.length,
              "database error, nothing was updated",
            ),
          ),
      )
      .with({ name: "delete_memories" }, ({ input }) => {
        const ids = R.unique(input.ids);
        return fns
          .deleteMemories(ids)
          .map((results) =>
            settle(
              call,
              results.map(
                (r): ItemResult =>
                  r.status === "deleted"
                    ? { line: `deleted #${r.id}`, status: "changed" }
                    : { line: `not found: #${r.id}`, status: "failed" },
              ),
            ),
          )
          .orElse(recoverDbError(fns.log, call, ids.length, "database error, nothing was deleted"));
      })
      .exhaustive();

export const runMemoryTool = (deps: MemoryToolDeps) => runParsed(executeMemoryTool(deps));
