# Tool calling instead of XML tags

Plan to replace the `<createMemories>` / `<recordMetrics>` / ... tags in Telegram replies with Anthropic
tool calls, modelled on teddygram's assistant.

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

### 3.1 Approach

Plain `messages.stream({ ..., tools }).finalMessage()`, one call per message, teddygram-style fire
and forget. Tool calls are parsed into the existing `MemoryMessageAnalysis` / `MetricMessageAnalysis`
values, then the existing effectful functions run them. Nothing downstream of extraction changes.

Not the SDK tool runner (`client.beta.messages.toolRunner` + `betaZodTool`, available in 0.70.1):

- Its `run` callbacks would do the DB writes inside the loop: effects in the middle, not at the edge.
- It always makes a second request after any tool call (to deliver `tool_result`s).
- Beta API.

Not structured outputs (`{ reply, memories, metrics }` JSON): the reply would become a JSON string
field, and it needs a newer SDK/model. Tool calls keep the reply as normal text.

### 3.2 Tools

Owned by the domain that executes them, replacing `MEMORY_TAGS` / `METRIC_TAGS`.

| Tool              | Input                             | Maps to                   |
| ----------------- | --------------------------------- | ------------------------- |
| `create_memories` | `{ memories: LLMCreateMemory[] }` | `analysis.memories`       |
| `edit_memories`   | `{ edits: LLMEditMemory[] }`      | `analysis.editMemories`   |
| `delete_memories` | `{ ids: string[] }`               | `analysis.deleteMemories` |
| `record_metrics`  | `{ metrics: LLMMetricEntry[] }`   | `metricAnalysis.toRecord` |
| `delete_metrics`  | `{ metrics: LLMDeleteMetric[] }`  | `metricAnalysis.toDelete` |

`input_schema` must be an object, so the current top-level arrays get wrapped. Arrays stay so one
call can carry many items; the model may also call a tool more than once (results concatenated).

Schemas come from the existing Zod schemas, not hand-written JSON:

```ts
// src/domains/memory/tools.ts
const CreateMemoriesInput = z.object({ memories: z.array(LLMCreateMemorySchema) });

const toInputSchema = (schema: z.ZodType) =>
  R.omit(z.toJSONSchema(schema, { io: "input" }), ["$schema"]) as Anthropic.Tool.InputSchema;

export const memoryTools: Anthropic.Tool[] = [
  {
    name: "create_memories",
    description:
      "Save new facts to long-term memory. Call this whenever the user shares something worth " +
      "remembering (events, preferences, people, plans). Not for facts already in the memory list.",
    input_schema: toInputSchema(CreateMemoriesInput),
  },
  ...
];

export const memoryAnalysisFromToolCalls = (calls: ToolCall[]): MemoryMessageAnalysis => ...
```

Checked: `z.toJSONSchema` on `{ memories: z.array(LLMCreateMemorySchema) }` gives a valid object
schema (`date` as `anyOf [string, null]`, `required: ["text"]`).

`memoryAnalysisFromToolCalls` is pure: filter by name, `safeParse` each input, concat. An invalid
input is dropped and returned in an `invalid` list for logging, same as today's `safeParse` misses
but now visible.

Descriptions should say _when_ to call, not just what (models decide tool use from them). The
behavioural guidelines in the prompt (e.g. "find the ID in the list before deleting") move into the
matching tool descriptions where they are about one tool.

### 3.3 LLM service

```ts
export type ToolCall = { id: string; name: string; input: unknown };
export type LLMReply = { text: string; toolCalls: ToolCall[]; stopReason: string | null };

// pure, unit-tested
export const toReply = (message: Anthropic.Message): LLMReply => ({
  text: message.content.filter((b) => b.type === "text").map((b) => b.text).join(""),
  toolCalls: message.content.filter((b) => b.type === "tool_use")
    .map(({ id, name, input }) => ({ id, name, input })),
  stopReason: message.stop_reason,
});

const generate = (deps) => ({ messages, systemPrompt, tools }) =>
  ResultAsync.fromPromise(anthropic.messages.stream({ ..., tools }).finalMessage(), llmError(...))
    .map(toReply);  // + existing usage log, refusal / empty handling

const generateText = (deps) => (args) => generate(deps)(args).map((r) => r.text);
```

`generateText` keeps its signature for briefing and retrospective. Joining all text blocks also fixes
the `content[0]` assumption.

### 3.4 handleMessage

```
llm.generate({ messages, systemPrompt, tools: [...memoryTools, ...metricTools] })
  -> reply
  -> memAnalysis    = memoryAnalysisFromToolCalls(reply.toolCalls)
     metricAnalysis = metricAnalysisFromToolCalls(reply.toolCalls)
  -> text = reply.text || followUp(reply)      (see 3.5)
  -> updateMemories / record / deleteMetrics   (unchanged)
  -> sendAndStoreMessage(text)                 (text only, as now)
```

- `stripAllTags` goes away (kept only for the legacy fallback, 3.6).
- Debug mode: instead of showing raw tags, append a rendered list of tool calls
  (`create_memories: 2, record_metrics: 1`) to the reply.
- The second `plugins.getConfig("telegram")` can reuse the first load while touching this code.

### 3.5 Tool-only replies

With `tool_choice: auto` the model usually writes text, then calls tools, then stops with
`stop_reason: "tool_use"`. Sometimes it emits only tool calls. Options:

1. **Prompt + canned fallback.** Prompt says "always reply to the user in text before using tools";
   if `text` is still empty, send a short canned acknowledgement. Zero extra calls.
2. **Follow-up turn.** If `text` is empty: second request with the assistant content plus a
   `tool_result` per call (`"saved"` or the validation error, `is_error: true`) and
   `tool_choice: { type: "none" }`, take that text. One extra call, only in that case.

Recommend 2: costs nothing in the common case and also lets the model see validation errors.
`tool_result` content is decided by the pure parse step, before any DB write, so effects stay at the
edge. Neither the tool calls nor the results are stored in history (same as teddygram).

### 3.6 User-edited system prompts

`systemPrompt` is a textarea in the telegram plugin config. Stored overrides still contain the tag
instructions, and the model would keep writing tags instead of calling tools.

- **Transition release:** run the legacy tag parser too and merge its output with the tool-call
  analysis; strip tags from the text. Log a warning when tags are found.
- **Dashboard notice:** if the stored `systemPrompt` contains `<createMemories>` (or any old tag),
  show "this prompt uses the old tag format; reset or edit it".
- **Next release:** delete the fallback.

Tool protocol now lives in code (tool definitions), so user prompts only describe behaviour and can
no longer break the data format.

## 4. Implementation steps

One commit each; `deno check`, `deno lint`, `mise run test` after every step (or the Bun equivalents
if #20 lands first; nothing here depends on the runtime besides the Zod import path).

1. **LLM service.** `ToolCall`, `LLMReply`, `toReply`, `generate`; `generateText` wraps it. Mock
   fixture: `makeMessageResponse` takes content blocks (text and `tool_use`). Tests for `toReply`
   (text only, text + tools, tools only, multiple text blocks). No behaviour change.
2. **Domain tools.** `src/domains/memory/tools.ts`, `src/domains/metrics/tools.ts`: wrapped input
   schemas, `Anthropic.Tool` defs, `*AnalysisFromToolCalls`. Tests: valid, invalid dropped and
   reported, repeated calls merged, unknown tool ignored, generated `input_schema` snapshot.
3. **handleMessage.** Pass tools, parse calls, legacy tag fallback merged in, debug rendering,
   follow-up turn for tool-only replies. Integration tests through `createTestHarness`: tool call
   creates a memory row, records a metric, tags still work, empty-text path makes a second call with
   `tool_result`s and `tool_choice: none`.
4. **Prompt.** Remove tag instructions and examples from `DEFAULT_SYSTEM_PROMPT` (`prompt.ts:19-80`),
   keep behavioural guidelines, add "reply in text before using tools". Dashboard notice for old-format
   overrides.
5. **Cleanup (next release).** Delete legacy fallback, `extractMemories` / `extractMetrics` tag code,
   `MEMORY_TAGS` / `METRIC_TAGS`, `CreateMemoriesSchema` etc. if unused, `extractTag` / `stripTag(s)`
   if unused.
6. **Optional: strict.** In SDK 0.70.1 `strict` exists only on beta tool types. After an SDK upgrade,
   set `strict: true` and build schemas with `z.strictObject` (`additionalProperties: false`), so
   inputs are schema-valid by construction. Keep the Zod parse anyway.

## 5. Risks and notes

- **Token cost.** Five tool definitions add a few hundred input tokens per request; removing ~60
  prompt lines of format instructions roughly offsets it. Tools render before the system prompt, so
  they would be a stable prefix if prompt caching is added later.
- **Model behaviour.** Default model is Haiku 4.5, which supports tools with `tool_choice: auto` and
  the current `thinking: disabled` + `temperature`. Newer models (Opus 5.5, Sonnet 5.5) reject
  disabled thinking, `temperature` and forced `tool_choice`, so the design only uses `auto`; the
  request params need revisiting on any model change regardless of this work.
- **Under-calling.** A model may say "noted" without calling the tool, as it can skip tags today.
  The existing guideline ("never say you've noted something unless...") stays, rephrased for tools.
- **Edit IDs.** `LLMEditMemorySchema.id` is a string while memory IDs are numbers. Could tighten to
  an integer in the tool schema; left as is to keep `updateMemories` unchanged.
- **Impurity.** `generate` is the only effect added (network). Parsing tool calls and building
  `tool_result`s are pure; DB writes stay in the existing domain functions, after parsing.
