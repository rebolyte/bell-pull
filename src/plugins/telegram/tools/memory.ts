import * as R from "remeda";
import * as z from "zod";
import { databaseFailure, defineTool, report } from "./define.ts";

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

export const memoryTools = [
  defineTool({
    name: "search_memories",
    description:
      "Search stored memories by keywords and/or a date range. Call this before saying you don't know or don't remember something, before editing or deleting a memory that isn't in the memory list you were given, and to look at date ranges that aren't listed. Results show each memory with its \"[ID: n]\". Provide at least one of query, from, to.",
    schema: searchInput,
    readOnly: true,
    async execute(input, { memory, log }) {
      const result = await memory.searchMemories(input);
      if (result.isErr()) return databaseFailure(log, result.error, "search failed", 0);
      const content = result.value.length
        ? memory.formatMemoriesForPrompt(result.value)
        : "No memories matched.";
      return { content, changed: 0, failed: 0 };
    },
  }),
  defineTool({
    name: "create_memories",
    description:
      "Save new memories. Call whenever the user shares something worth remembering in future conversations (events, plans, preferences, facts about their life). Memories are the only way you remember between conversations, so only tell the user something is noted if this call reports it saved. Don't save what is already stored in the memory list; memories already stored are reported back and not saved again. One short sentence per memory, with all the important details.",
    schema: createInput,
    async execute({ memories }, { memory, pluginConfig, log }) {
      const result = await memory.createMemories(memories, pluginConfig);
      if (result.isErr())
        return databaseFailure(log, result.error, "nothing was saved", memories.length);
      const saved = result.value;
      const skipped = memories.length - saved.length;
      return report(
        [
          ...saved.map((m) => `saved #${m.id}: ${m.date ? `${m.date} ` : ""}${m.text}`),
          ...(skipped > 0 ? [`${skipped} already stored, not saved again`] : []),
        ],
        saved.length,
      );
    },
  }),
  defineTool({
    name: "edit_memories",
    description:
      'Change the text or date of existing memories. Call when the user corrects or updates something already stored. Use the id from "[ID: n]" in the memory list or a search_memories result; if the memory isn\'t listed, search first. Each edit needs text or date.',
    schema: editInput,
    async execute({ edits }, { memory, log }) {
      const results = await Array.fromAsync(edits, (edit) =>
        memory.editMemory(edit).match(
          (found) => ({ changed: found, line: `${found ? "updated" : "not found:"} #${edit.id}` }),
          (error) => {
            log.error("Chat tool failed", { error });
            return { changed: false, line: `could not update #${edit.id}` };
          },
        ),
      );
      const changed = R.sumBy(results, (r) => Number(r.changed));
      return report(
        results.map((r) => r.line),
        changed,
        edits.length - changed,
      );
    },
  }),
  defineTool({
    name: "delete_memories",
    description:
      'Delete memories by id. Call only when the user asks you to forget or remove something. Use the ids from "[ID: n]" in the memory list or a search_memories result; if the memory isn\'t listed, search first.',
    schema: deleteInput,
    async execute({ ids }, { memory, log }) {
      const targets = R.unique(ids);
      const result = await memory.deleteMemories(targets);
      if (result.isErr())
        return databaseFailure(log, result.error, "nothing was deleted", targets.length);
      const deleted = result.value;
      const lines = targets.map((id) =>
        deleted.includes(id) ? `deleted #${id}` : `not found: #${id}`,
      );
      return report(lines, deleted.length, targets.length - deleted.length);
    },
  }),
];
