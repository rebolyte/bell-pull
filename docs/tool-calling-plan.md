# Tool calling instead of XML tags

Plan to replace the `<createMemories>` / `<recordMetrics>` / ... tags in Telegram replies with Anthropic
tool calls. Starts from teddygram's fire-and-forget approach and extends it to a closed loop
that reports save results back to the model.

## 1. How teddygram does it

Files (rebolyte/teddygram):

| File                                     | Role                                                           |
| ---------------------------------------- | -------------------------------------------------------------- |
| `src/server/domains/assistant/tools.ts`  | `ASSISTANT_TOOLS: Anthropic.Messages.Tool[]`, raw JSON schema  |
| `src/server/services/llm.ts:128`         | `streamWithTools`: `anthropic.messages.stream({ ..., tools })` |
| `src/server/domains/assistant/index.ts`  | `streamChat`: stream events -> SSE `text` / `tool` / `done`    |
| `src/server/domains/assistant/prompt.ts` | short system prompt + current doc state, "use the tools"       |
| `src/client/assistant/apply-tool.ts`     | pure `applyTool({ name, input }) => Action[]`                  |
| `src/client/hooks/use-assistant-chat.ts` | parses SSE, `dispatch(...applyTool(data))`                     |

Flow:

```
user msg -> store -> history -> mapToLLM
  -> messages.stream({ system, messages, tools })
     content_block_start (tool_use)  -> remember tool name
     content_block_delta text_delta  -> SSE "text" (+ accumulate reply)
     content_block_delta input_json  -> accumulate partial_json
     content_block_stop              -> SSE "tool" { name, input: JSON.parse(acc) }
     message_stop                    -> store reply text only, SSE "done"
client: applyTool(tool) -> reducer actions
```

Tool definition shape:

```ts
{
  name: "add_emoji",
  description: "Stamp an emoji at a position on the canvas. ...",
  input_schema: {
    type: "object",
    properties: { emoji: { type: "string" }, x: { type: "number" }, y: { type: "number" }, ... },
    required: ["emoji", "x", "y"],
  },
}
```

Properties worth knowing:

- **Fire and forget.** Tools are commands, not queries. No `tool_result` is ever sent back; a
  response that ends with `stop_reason: "tool_use"` is just treated as done.
- **Only text goes into history.** `tool_use` blocks are never replayed, so the API never sees a
  dangling `tool_use` without its `tool_result` (that would be a 400).
- **State via prompt, not tools.** The current document is injected into the system prompt each
  turn; the model never needs a read tool.
- **Effects at the edge.** Server streams intents; the client turns them into reducer actions with a
  pure switch.
- **Gaps.** Inputs are cast, not validated (`tool.input.x as number`). `JSON.parse` inside the stream
  loop can throw. No handling for a response that is all tool calls and no text.

## 2. Bell Pull today

`handleMessage` (`src/plugins/telegram/index.ts:72`):

```
store msg -> combine(memories, history, telegram config, topMetrics)
  -> system prompt with tag instructions (prompt.ts:19-80)
  -> llm.generateText  (returns content[0] only)
  -> memory.extractMemories(text)   extractTag + jsonParsed zod
  -> metrics.extractMetrics(text)
  -> stripAllTags(text) unless LOG_LEVEL=debug
  -> updateMemories / metrics.record / metrics.deleteMetrics
  -> sendAndStoreMessage(stripped text)
```

Problems:

- Format lives in a user-editable prompt; a model slip (bad JSON, second tag block, typo in tag
  name) silently drops data. `extractTag` takes the first match only.
- ~60 lines of the prompt are format instructions and examples.
- Stripping is regex over free text; leftovers leak to the user.
- `generateText` reads `content[0]`; with tools that is often not the text.

## 3. Proposed design

### 3.1 Model and request settings

Switch outright to Claude Haiku 5.5 and a current SDK. No transition release, no legacy tag parser.

- **SDK:** upgrade `@anthropic-ai/sdk` from 0.70.1 to latest. 0.70.1 predates adaptive thinking and
  `output_config.effort`, and types `strict` only in the beta namespace.
- **Model:** default `ANTHROPIC_MODEL` to `claude-haiku-5-5` (no date suffix). $0.10 / $0.50 per MTok
  for prompts up to 100K tokens ($0.50 / $2.50 above), vs $1 / $5 for Haiku 4.5 today.
- **Request params** (Haiku 5.5 rejects some current ones):
  - drop `temperature` (400 on non-default values). Leave `thinking` unset: adaptive is the default.
    `thinking: disabled` is still accepted at effort `high` or below, but effort is the better lever.
  - `output_config: { effort: "low" }` to start (chat; default is `medium`). Measure before raising.
  - `max_tokens` default 4196 -> ~16000; thinking tokens count against it, and the new tokenizer
    makes the same text ~30% more tokens.
  - `tool_choice` stays `auto`. Forced `any` / `tool` is accepted on Haiku 5.5 but skips thinking;
    `{ type: "none" }` forces a text-only reply.
  - `strict: true` on every tool, schemas with `additionalProperties: false`.
  - no `fallbacks` parameter: Haiku 5.5 has no server-side refusal fallback (a model list is a 400).
    Keep the existing `stop_reason === "refusal"` branch; refusals are new compared with Haiku 4.5.
  - no assistant prefill (400). `generateText` only logs when the last message is from the
    assistant; make that an error instead. `mapToLLM(history)` already ends with the user's message.
- **Responses can start with `thinking` blocks** (empty text by default). Read blocks by type, never
  `content[0]`, and replay them unchanged inside a tool loop.
- **`MODEL_RATES`** in `llm.ts`: add Haiku 5.5 with both rate cards (pick by prompt size).
- **Prompt caching** minimum on Haiku 5.5 is 512 tokens (4,096 on Haiku 4.5), so the system prompt
  is now big enough to cache.

Not the SDK tool runner (`client.beta.messages.toolRunner` + `betaZodTool`): its `run` callbacks
would do DB writes inside the SDK's loop, and it is beta. A hand-written loop of ~30 lines keeps
effects explicit (3.5). Not structured outputs (`{ reply, memories, ... }` JSON): the reply becomes
a JSON string field, and there is no way to report outcomes back.

### 3.2 Tools

Owned by the domain that executes them, replacing `MEMORY_TAGS` / `METRIC_TAGS`.

| Tool              | Input                             | Executes                        |
| ----------------- | --------------------------------- | ------------------------------- |
| `search_memories` | `{ query?, from?, to?, limit? }`  | FTS5 search, read-only (3.6)    |
| `create_memories` | `{ memories: LLMCreateMemory[] }` | memory insert                   |
| `edit_memories`   | `{ edits: LLMEditMemory[] }`      | memory update by id             |
| `delete_memories` | `{ ids: number[] }`               | memory delete by id             |
| `record_metrics`  | `{ metrics: LLMMetricEntry[] }`   | `metrics.record` (date default) |
| `delete_metrics`  | `{ metrics: LLMDeleteMetric[] }`  | `metrics.deleteMetrics`         |

`input_schema` must be an object, so the current top-level arrays get wrapped. The model may also
call a tool more than once in one response; each call is handled separately. Memory ids become
integers in the tool schemas (they are strings today only because they came out of tag JSON).

Schemas come from the existing Zod schemas, not hand-written JSON:

```ts
// src/domains/memory/tools.ts
const CreateMemoriesInput = z.strictObject({ memories: z.array(LLMCreateMemorySchema) });

const toInputSchema = (schema: z.ZodType) =>
  R.omit(z.toJSONSchema(schema, { io: "input" }), ["$schema"]) as Anthropic.Tool.InputSchema;

export const memoryTools: Anthropic.Tool[] = [
  {
    name: "create_memories",
    description:
      "Save new facts to long-term memory. Call this whenever the user shares something worth " +
      "remembering (events, preferences, people, plans). Not for facts already in the memory list.",
    input_schema: toInputSchema(CreateMemoriesInput),
    strict: true,
  },
  ...
];
```

Checked: `z.toJSONSchema` on `{ memories: z.array(LLMCreateMemorySchema) }` gives a valid object
schema (`date` as `anyOf [string, null]`, `required: ["text"]`). Nested objects need
`z.strictObject` too for strict mode.

Descriptions say _when_ to call, not just what. Prompt guidelines that are about one tool ("find the
ID in the list before deleting") move into that tool's description.

`eager_input_streaming` stays off: inputs are small, and with it on the API stops validating inputs,
which defeats `strict`.

### 3.3 LLM service

```ts
export type ToolCall = { id: string; name: string; input: unknown };
export type LLMReply = {
  text: string;
  toolCalls: ToolCall[];
  stopReason: Anthropic.StopReason | null;
  content: Anthropic.ContentBlock[];   // replayed unchanged inside a loop (3.5)
};

// pure, unit-tested
export const toReply = (message: Anthropic.Message): LLMReply => ({
  text: message.content.filter((b) => b.type === "text").map((b) => b.text).join(""),
  toolCalls: message.content.filter((b) => b.type === "tool_use")
    .map(({ id, name, input }) => ({ id, name, input })),
  stopReason: message.stop_reason,
  content: message.content,
});

const generate = (deps) => ({ messages, systemPrompt, tools, toolChoice }) =>
  ResultAsync.fromPromise(anthropic.messages.stream({ ... }).finalMessage(), llmError(...))
    .map(toReply);  // + usage log, refusal / empty handling

const generateText = (deps) => (args) => generate(deps)(args).map((r) => r.text);
```

`generateText` keeps its signature for briefing and retrospective; joining all text blocks also
fixes the `content[0]` assumption.

### 3.4 Option A: fire and forget (teddygram)

One request. Parse tool calls into the existing `MemoryMessageAnalysis` / `MetricMessageAnalysis`,
run `updateMemories` / `record` / `deleteMetrics`, send `reply.text`.

- Cheapest: one call per message.
- The model never learns whether anything saved. It says "noted" before the write happens; a DB
  error or a skipped duplicate is invisible to it and to the user.
- A response can be tool calls only, with no text, so it needs a canned fallback or a second call
  anyway.
- No `search_memories`: a tool whose answer the model needs requires a `tool_result`.

### 3.5 Option B: closed loop (recommended)

Execute each tool call, send the real outcome back as a `tool_result`, let the model write the
reply knowing what happened. Saves and failures reach the user in the model's own words.

```
messages = mapToLLM(history)
loop (max 3 iterations):
  reply = llm.generate({ system, messages, tools })               effect: network
  if reply.stopReason in (refusal, max_tokens) -> stop, apology
  if no toolCalls -> done, send reply.text
  parsed   = reply.toolCalls.map(parseToolCall)                     pure
  outcomes = execute(parsed)                                        effect: db, per call
  results  = outcomes.map(toToolResult)                             pure
  messages = [...messages,
              { role: "assistant", content: reply.content },        unchanged, thinking included
              { role: "user", content: results }]                   all results in one message
after max iterations: one more call with tool_choice: none to force a text reply
send + store final text only
```

Pieces, data in / data out:

```ts
type Parsed =
  | { kind: "ok"; call: ToolCall; action: ToolAction }      // discriminated by tool name
  | { kind: "invalid"; call: ToolCall; error: string }
  | { kind: "unknown"; call: ToolCall };

type Outcome =
  | { kind: "done"; call: ToolCall; summary: string }        // "saved #42: dentist 2026-12-20"
  | { kind: "failed"; call: ToolCall; error: string };       // validation, not found, db error

const parseToolCall = (call: ToolCall): Parsed => ...       // pure, zod safeParse per tool
const execute = (deps) => (p: Parsed): ResultAsync<Outcome, never> => ...  // errors become Outcomes
const toToolResult = (o: Outcome): Anthropic.ToolResultBlockParam => ({
  type: "tool_result",
  tool_use_id: o.call.id,
  content: o.kind === "done" ? o.summary : o.error,
  ...(o.kind === "failed" ? { is_error: true } : {}),
});
```

`execute` never fails the chain: a DB error on one call becomes a `failed` outcome for that call,
the others still run, and the model gets to say "I couldn't save X". Today a single DB error aborts
the whole message and sends the generic apology.

Domain functions need to report what happened instead of returning `void`:

| Today                                                  | Needed                                                                                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `updateMemories(analysis)` -> `void`                   | `createMemories` -> `{ id, text, date }[]` via `.returning`; duplicates reported as skipped (today `onConflict doNothing` hides them) |
| edits: `parseInt` NaN and missing ids silently skipped | `editMemories` -> per id `updated` / `not found` (`numUpdatedRows`)                                                                   |
| deletes: same                                          | `deleteMemories` -> per id `deleted` / `not found`                                                                                    |
| `metrics.record` / `deleteMetrics` -> `void`           | count recorded / deleted, not-found for deletes                                                                                       |

Returning created ids lets the model edit or delete in the same turn, and lets it tell the user
exactly what it saved.

What the user sees:

- **Success:** model reply after results, e.g. "Saved: dentist Friday 20 Dec at 3pm."
- **Validation error** (`is_error`): model usually corrects and calls again within the loop; if it
  can't, it says so.
- **Not found** (stale id): model says it couldn't find that memory, can ask which one.
- **DB error:** "I couldn't save that just now" instead of the generic apology.
- **Optional deterministic footer:** append a code-generated line from the outcomes
  (`saved 2, failed 1`) so the user can trust it regardless of model wording. Pure function of
  `Outcome[]`; could replace today's debug-mode tag dump (on for `LOG_LEVEL=debug` only, or always).

Loop rules (current models):

- Within one message's loop, append `reply.content` unchanged (thinking blocks included) and keep
  `system` and `tools` byte-identical across iterations; editing that prefix invalidates the thinking
  blocks.
- Across messages, history is rebuilt from the `messages` table as text only, as now. No earlier
  thinking is replayed, so nothing there to invalidate. Tool calls and results are not stored.
- All `tool_result`s for one response go in a single user message.
- Check `stop_reason` before running tools: never execute calls from a `refusal` or `max_tokens`
  response (truncated input).
- Cap tool rounds (4: enough for search, then write, then a corrected retry); then force text with
  `tool_choice: { type: "none" }`.

Cost: two calls for a message that uses tools (tool turn + reply turn), three when it searches
first, one for chat-only messages.
The second call re-sends the same system prompt; prompt caching (`cache_control` on the system block)
makes that cheap if the prefix is over the minimum cacheable size.

Opens up later (not in scope): more read tools such as `get_metric_trend`.

### 3.6 search_memories

Read tool, so it only works with the closed loop. Lets the system prompt stop inlining every memory,
and gives the model ids for edits and deletes of memories that are not in the prompt.

**Input** (all optional, at least one of `query` / `from` / `to` enforced in Zod):

```ts
const SearchMemoriesInput = z.strictObject({
  query: z.string().optional(), // free text, matched against text and tags
  from: z.string().optional(), // yyyy-MM-dd, inclusive, dated memories only
  to: z.string().optional(),
  limit: z.number().int().optional(), // default 20, capped at 50 in code
});
```

Description: "Search long-term memory. Call this before saying you don't know or don't remember
something, before editing or deleting a memory that is not in the list above, and when the user asks
about a date range outside the coming week." Plus today's date, since the model resolves relative
dates ("last March") itself.

**Storage: SQLite FTS5.** Checked: `CREATE VIRTUAL TABLE ... USING fts5(...)` works under both
Deno's and Bun's `node:sqlite`. Migration `0006`:

```sql
CREATE VIRTUAL TABLE memories_fts USING fts5(
  text, tags, content='memories', content_rowid='id', tokenize='porter unicode61'
);
-- triggers on memories: AFTER INSERT / AFTER DELETE / AFTER UPDATE keep the index in sync
-- (external-content pattern: delete row from index, insert new values)
INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');  -- backfill
```

Porter stemming gives "dentists" -> "dentist"; tags are indexed, so `query: "family"` finds tagged
memories. `bm25()` orders results.

**Query building is pure:** `toFtsQuery("mom's birthday dinner?")` -> `"mom" OR "birthday" OR
"dinner"`. Split on non-word characters, drop 1-character tokens, quote each term, join with `OR`, so
model text can never be FTS syntax (quotes, `-`, `:` and `NEAR` would otherwise error or change
meaning). Empty after cleaning -> date-only query, or `No memories matched.` if there is no range.

**Domain function** (`memory.searchMemories`, Kysely + `sql` for the `MATCH`):

- `query` only: FTS match, ordered by `bm25`, `limit`.
- `from` / `to` only: dated memories in range, ordered by date (same shape as `getAllMemories`'s
  dated query).
- both: FTS match filtered by date range.
- returns `Memory[]` through `parseMemory`, as the other queries do.

**Tool result:** the memories formatted with the existing `formatMemoriesForPrompt` (same
`[ID: n]` lines as the system prompt, so the model reads one format), or `No memories matched.`
Not an error: an empty result is information. Searches don't count in the saved / failed footer.

**What the system prompt keeps inlining.** Today `handleMessage` inlines `getAllMemories()`: every
dated and undated memory. With search:

- dated memories from 7 days ago to 14 days ahead (like `getRelevantMemories`, wider forward window),
- the 50 most recently modified undated memories,
- a line saying more exist and `search_memories` finds them.

The numbers go in the telegram plugin config. While the store is small (< ~200 memories), inlining
everything is still fine and keeps chat turns to one call; the switch can be a threshold rather than
a flag day. Intake mode (< 25 memories) is unchanged.

### 3.7 handleMessage

```
store msg -> combine(promptMemories (3.6), history, telegram config, topMetrics)
  -> systemPrompt (no format instructions)
  -> runToolLoop({ system, messages: mapToLLM(history), tools: [...memoryTools, ...metricTools] })
     (memoryTools includes search_memories)
  -> { text, outcomes }
  -> sendAndStoreMessage(text (+ footer))
```

`runToolLoop` lives in the telegram plugin (or a small `domains/assistant` if briefing gets tools
later). `stripAllTags`, `extractMemories`, `extractMetrics` and the second
`plugins.getConfig("telegram")` go away; the source / `sourcePluginId` for saved rows comes from the
first config load.

### 3.8 Stored prompt overrides

`systemPrompt` is a user-editable textarea. Stored overrides still contain tag instructions and
would make the model write tags. No compatibility code: reset the override in the dashboard after
deploy (or a one-off migration that clears it if it contains `<createMemories>`).

## 4. Implementation steps

One commit each; type check, lint and tests after every step (Deno or Bun, whichever is on main).

1. **SDK and model.** Upgrade `@anthropic-ai/sdk`; new defaults (`claude-haiku-5-5`, effort `low`,
   `max_tokens` 16000); remove `thinking: disabled` and `temperature`; prefill guard becomes an
   error; Haiku 5.5 in `MODEL_RATES`. Briefing and retrospective keep working through `generateText`.
2. **LLM service.** `ToolCall`, `LLMReply`, `toReply`, `generate`; `generateText` wraps it. Mock
   fixture `makeMessageResponse` takes content blocks (text, `tool_use`, `thinking`). Tests for
   `toReply`.
3. **Domain write results.** `createMemories` / `editMemories` / `deleteMemories` and metrics
   record/delete return per-item results (ids, not found, skipped duplicates). Tests.
4. **Memory search.** Migration `0006` (FTS5 table, sync triggers, rebuild), `toFtsQuery`,
   `memory.searchMemories`, prompt-memory selection (window + recent undated, threshold). Tests:
   index stays in sync on insert / edit / delete, stemming, tag match, date-only and combined
   queries, hostile query text (`"`, `-`, `NEAR`, empty) never throws.
5. **Domain tools.** `src/domains/memory/tools.ts`, `src/domains/metrics/tools.ts`: strict input
   schemas, `Anthropic.Tool` defs, `parseToolCall`, `execute`, `toToolResult`. Tests: valid, invalid,
   unknown tool, not found, DB error becomes `failed`, search formatting and empty result, generated
   `input_schema` snapshot.
6. **Loop + handleMessage.** `runToolLoop`, wire into `handleMessage`, footer. Integration tests via
   `createTestHarness` with scripted mock responses: tool call then reply (2 calls, row exists, second
   request carries `tool_result`), invalid input then corrected call, DB failure reported, refusal
   stops without executing, iteration cap forces `tool_choice: none`, search then edit of a memory
   not in the prompt (3 calls).
7. **Prompt and cleanup.** Remove tag instructions and examples from `DEFAULT_SYSTEM_PROMPT`
   (`prompt.ts:19-80`), keep behavioural guidelines. Delete `extractMemories`, `extractMetrics`,
   `MEMORY_TAGS`, `METRIC_TAGS`, `CreateMemoriesSchema` / `EditMemoriesSchema` / `DeleteMemoriesSchema`,
   `RecordMetricsSchema` / `DeleteMetricsSchema`, `updateMemories`, and `extractTag` / `stripTag(s)`
   if nothing else uses them. Reset the stored prompt override.

## 5. Risks and notes

- **Cost.** Haiku 5.5 is a tenth of Haiku 4.5's per-token price, but the same text is ~30% more
  tokens and thinking adds output tokens. Option B adds a second call on tool turns; prompt caching
  the system prompt keeps that cheap. Five tool definitions add a few hundred input tokens; removing
  ~60 prompt lines of format instructions roughly offsets that. Recount with `count_tokens` against
  `claude-haiku-5-5` after the switch.
- **Effort `low` behaviour.** At `low` the model is more likely to skip a step in long prompts. If it
  under-calls tools, try `medium` before adding prompt text.
- **Latency.** Two sequential calls on tool turns, three with a search. The bot sends no typing indicator today; a `sendChatAction("typing")` before the loop would cover the wait.
- **Under-searching.** With fewer memories inlined, a model that doesn't search will claim not to
  know things it has stored. Mitigations: the description's "call this before saying you don't
  know", the inline threshold, and effort `medium` if `low` skips searches. Worth a small eval of
  recall questions before shrinking the inline set.
- **Under-calling.** A model may say "noted" without calling the tool. With Option B, the footer
  makes that visible; the prompt rule ("never say you've saved something unless a tool result
  confirms it") becomes checkable.
- **Refusals.** New on Haiku 5.5 (safety classifiers; categories in `stop_details`). No fallback
  model: the existing refusal branch sends the apology. A refusal inside the loop stops it without
  running that response's tool calls.
- **Upgrading later.** Moving to Opus 5.5 or Sonnet 5.5 changes a few things: they reject forced
  `tool_choice`, may return text written before a tool call as an empty progress-update `thinking`
  block (another reason to prefer Option B), and support server-side refusal fallbacks.
- **Impurity.** New effects: `generate` (network) and `execute` (DB reads and writes), both at the
  edge of the loop. `toReply`, `parseToolCall`, `toToolResult`, `toFtsQuery` and the footer are
  pure. The FTS triggers are DB-side effects of writes, same as the existing `last_modified` trigger. The loop itself threads
  `messages` through iterations as a value (a fold / recursion, not a mutated array).
