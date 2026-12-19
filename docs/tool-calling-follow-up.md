# Sol's plan for simplifying Telegram tool calls

A user can chat, recall an old fact or request changes. Claude can take several steps. Each step sees what actually happened in SQLite. Only the completed reply or a fallback reaches Telegram and history.

## Design the caller first

Keep one public interface for Telegram chat, `handleMessage(ctx, deps): Promise<void>`. The caller supplies an authorized update and the existing dependencies. Completion means delivery and history writes have settled, including any error reply.

Use ordinary `async` functions returning `Promise<Result<T, AppError>>` for the private workflow. Await the existing `ResultAsync` operations directly. The following sketches show the intended control flow.

```ts
async function respond(message: MessageContext, deps: BotDeps) {
  const stored = await deps.messages.storeChatMessage(incomingMessage(message));
  if (stored.isErr()) return err(stored.error);

  const turn = await startTurn(stored.value, deps);
  if (turn.isErr()) return err(turn.error);

  const reply = await answer(turn.value, deps);
  if (reply.isErr()) return err(reply.error);

  return sendAndStoreMessage({
    msgCtx: message,
    ...reply.value,
    messagesDomain: deps.messages,
    config: deps.config,
    retry: deps.retry,
  });
}
```

`handleMessage` filters commands, awaits this workflow and handles an error once. Keep the interesting decisions visible in ordinary named functions at file scope. Remove callbacks that only pass values to another callback.

| Where to look | What belongs there |
| --- | --- |
| Telegram chat | Store the incoming message, read settings and the local date once, load context, ask Claude and deliver. `answer` returns `{ content, footer? }`. The handler never sees tool calls, rounds or stop reasons. |
| Telegram prompt and reply formatting | Pure functions turn loaded data into instructions and completed results into user-facing text. |
| Chat tools | The six operations Claude can request, their validation, execution order and safe result text. Group entries by memories and metrics. |
| Memory and metrics domains | SQLite operations, identity, deduplication and authoritative write results shared with importers. |
| Existing LLM module | Send one request, decode blocks and report usage. Briefings and retrospectives keep using `generateText`. |

**Keep the loop private to chat.** Only Telegram chat needs it today. Keep the clock, SQLite, Claude and delivery effects in the workflow. Reuse the real domains with in-memory SQLite and the existing Claude and Telegram mock adapters. A second tool-using caller would justify reconsidering the seam.

**Keep the loop flat.** Keep the prompt and definitions fixed. Only the transcript, round number and write totals change between requests. Put the stop decisions before the first possible write.

```ts
async function answer(turn: ChatTurn, deps: ChatDeps): Promise<Result<Reply, AppError>> {
  const final = turn.round === 4;
  const response = await deps.llm.generate(requestFor(turn, final));
  if (response.isErr()) {
    if (turn.round === 0) return err(response.error);
    return ok(fallback(turn.writes));
  }

  const { stopReason, text, toolCalls, content } = response.value;
  if (stopReason === "refusal") return ok(refusal(turn.writes));
  if (stopReason === "max_tokens") return ok(fallback(turn.writes));
  if (toolCalls.length === 0) return ok(completedReply(text, turn.writes));
  if (final) return ok(fallback(turn.writes));

  const results = await executeTools(toolCalls, turn.toolContext);
  return answer(nextTurn(turn, content, results), deps);
}
```

`startTurn` prepares round zero. Its tool context contains only the date, source, memory, metrics and logger. `completedReply` handles blank text. `nextTurn` is pure. It appends the original assistant content and one user message containing this round's results, adds write totals and advances the round.

**Give each tool one home.** Keep the schema, instructions, operation and result formatting together. For example, the memory tools list includes this entry.

```ts
defineTool({
  name: "create_memories",
  description: "Save new facts, preferences and events the user wants remembered.",
  schema: createInput,
  async execute({ memories }, { memory, pluginConfig }) {
    const result = await memory.createMemories(memories, pluginConfig);
    if (result.isErr()) return failedSave(result.error, memories.length);
    return describeSavedMemories(result.value);
  },
});
```

Use one static list. A small `defineTool` pairs the generated strict definition with a function that accepts unknown input, validates once and calls the typed executor. Pass the current date, source and domain dependencies at execution time. Advertise `tools.map(tool => tool.definition)` and look up `tools.find(tool => tool.definition.name === call.name)` from that same list. Attach Claude's call ID in one place. The loop needs only the ordered results for this round and their write totals.

**Deletion test.** Remove `makeRunCall`, its file, the injected `runCall` callback, separate schema and description maps, `Parsed`, `ToolAction`, `makeParser`, `runParsed` and the two domain dispatch switches. Adding a seventh tool for an existing domain should require one entry and its behavior test. The handler, loop and routing logic should have zero edits.

## Preserve rollback points

- Work forward from the current tip of `claude/tool-calling-plan`. The original implementation is at `025d419` and the first handoff at `d8e3ba5`. Make one new commit per numbered step. Keep fixes and their regression tests together. Never amend, rebase, squash, reset or force-push this history.
- Run `mise run test --dots` before starting. The review baseline was 284 passing tests. For each bug, reproduce the failure first. For refactors, establish passing behavior tests before removing old coverage.
- Before each commit run `mise run test --dots`, `mise run ts:check`, `mise run lint` and `git diff --check`. Review the staged diff. Record each commit SHA in the handoff.
- To inspect an earlier version, use a separate worktree with a disposable database. To undo changes on this branch, use `git revert` newest first. See step 7 for database rollback.

## Commit sequence

### 1. Fix conversation order

In `src/domains/messages/index.ts`, order by `createdAt DESC, id DESC` before applying the limit and reversing. Correct the backwards expectation in `telegram-flow.test.ts`.

Verify equal timestamps explicitly. Claude must receive the older question, its answer, then the current question. With a limit of two, the query must retain the newest two rows.

### 2. Put the tests at the chat interface

Use `telegram-flow.test.ts` through `handleMessage`. Expose typed captured requests in `tests/fixtures/mocks.ts`. Move distinct protocol cases out of the second scripted loop harness, then retire that harness. Replace tests of old behavior alongside each fix.

Verify a search finds a memory omitted from the prompt. Have the scripted Claude adapter read the ID from the actual result before requesting the edit. Assert the intended row changed, a second row stayed intact, and the next conversation contains only ordered user and reply text. Check a pair of dependent operations in one response, such as an edit followed by a search for the new text, to prove execution order.

### 3. Replace the dispatcher with executable tools

Implement the single list above. Move the model-facing definitions beside the chat workflow, grouped by domain. Keep the existing domain operations callable independently. Remove the old routing and parser tests in this commit.

Verify the six advertised definitions have unique names, strict mode, closed nested objects, required fields and integer IDs. Exercise each through chat. Unknown names including `toString` and invalid input must produce error results without writes. Make the first write fail and the second succeed. Assert both result IDs, safe contents, error flags, persisted rows and Telegram output.

### 4. Flatten the conversation and report what happened

Implement `answer` with four tool rounds and one forced text request. Execute calls sequentially, replay the exact assistant blocks and send one ordered user message containing every result. Keep system and tools stable. Remove `earlierText`, `finalText`, `hasFailures`, `replied`, nested outcome arrays and `isCorrected`.

| Situation | Required behavior |
| --- | --- |
| Plain chat | Send the completed text after one request. |
| Refusal, truncation or calls beyond the cap | Execute zero calls from that response. Use the appropriate fallback, including for text-only truncation. |
| Skipped duplicate followed by empty final text | Send a fallback. The pre-tool claim “I saved a new note” must never reach delivery or history. |
| First generation fails | Return the error for the existing bot error path. |
| Later generation fails after a save | Preserve the row. Send fallback with the saved count. |
| Delete #99 fails, then delete #1 succeeds | Report one change and one failed attempt. |
| Invalid input followed by a valid save, or a search failure | Report the error to Claude. Validation, searches and skips contribute zero failed writes. |

Count actual changes and failed write attempts, including missing targets. Show nonzero counts for failed writes, fallback after writes and debug mode. Keep the footer out of history.

### 5. Make the handler read top to bottom

Wire the workflow above. Read the Telegram config once and reuse its source metadata. Load memories, ordered history and top metrics together. Pass the same local date to prompt selection, prompt formatting and metric defaults. Make `handleBotError` return its delivery promise and await it. Keep retries scoped to delivery.

Verify intake uses the total memory count, omitted memories are discoverable, and recall is encouraged even when nothing needs saving. Verify a delivery retry never repeats a tool write. Hold an error reply pending and check the handler awaits it.

### 6. Give the domains ownership of write results

Rename `LLMCreateMemory` to `NewMemory` and `LLMDeleteMetric` to `MetricKey`. Reuse the memory row serializer. Preserve the plugin SDK export through an alias for existing consumers. Keep importer-only fields out of Claude's input schema.

Apply metric defaults before deduplicating. Let `metrics.record` own last-value-wins by date, metric and source. Return the effective entries so the summary and count agree. Preserve existing cross-source delete behavior and make the number of deleted rows explicit.

Verify repeated values, distinct sources, date defaults and deletion across two sources. Check Apple Health, calendar and other importer callers still type-check and preserve source metadata.

### 7. Make memory deduplication atomic

Keep this migration and its matching write code in one isolated commit. Add a new migration after `0006`. Preserve the external-ID upsert path and the existing index used by older code. Enforce uniqueness for ordinary memories by source, date and text, including null source or date. Keep null distinct from an empty string.

Check for existing duplicate groups before adding the index. If found, report the conflicting IDs and leave the rows intact pending a data decision. Never silently discard memories or metadata. Use SQLite conflict handling and `RETURNING` to report saved and skipped inputs. Remove the read-before-write race and repeated batch scans.

Verify concurrent identical undated creates yield one row, one save and one skip. Cover null source, distinct sources, in-batch repeats, external-ID updates and FTS integrity. Test upgrade, rollback and re-upgrade from a populated disposable database, including the duplicate preflight.

Git rollback leaves SQLite state in place. Verify the old writer against the upgraded schema. To undo a deployed migration, back up the database and run its tested down migration while the migration file is still available and that migration is latest. Then revert the code commit.

### 8. Remove tests that duplicate coverage or pass for the wrong reason

Keep direct tests for pure rules and SQLite behavior. Drop exact log counts and redundant LLM block tests.

- Keep the 60-row search limit test. Remove the one-row clamp claim.
- Start date-clearing tests with a dated row and read back both date and text.
- Seed `lastModified` on insert with recency opposite to ID order. The update trigger overwrites supplied timestamps. Test ties separately.
- Assert invalid writes leave seeded data intact. Assert a later conversation contains ordered text only, including the current user message last.

For each removed scenario, identify the surviving assertion or the retired behavior. A useful check is whether breaking the behavior would fail that assertion.

### 9. Verify model behavior and condense the original plan

Run the normal checks and smoke-test with `mise run dev` using isolated test data. With configured model access, run synthetic conversations against the configured model and a fake Telegram sender. Check ordinary chat, saving, recall outside the prompt, correction and failed saves. Record actual tool choices, resulting rows and reply accuracy. Report any unrun live cases separately.

In a new commit, shorten `docs/tool-calling-plan.md` to the chosen protocol, persistence rules, failure policy, search behavior and rollout steps. Include the manual replacement of old XML prompt overrides. Clearing the dashboard field preserves its existing value. Keep the original design accessible at `025d419`.
