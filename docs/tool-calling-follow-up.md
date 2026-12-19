# Sol's plan for simplifying Telegram tool calls

Start from `claude/tool-calling-plan` at `025d419` or a descendant. Read [the original design](tool-calling-plan.md#35-option-b-closed-loop-recommended) for the protocol. The goal is to let a reader trace one Telegram message through Claude, SQLite and the final reply, and trust what the bot says happened.

## Preserve rollback points

- Work forward from the current tip. Make one new commit per numbered step. Keep fixes and their regression tests together. Never amend, rebase, squash, reset or force-push this history.
- Run `mise run test --dots` before starting. The review baseline was 284 passing tests. For each bug, reproduce the failure first. For refactors, establish passing behavior tests before removing old coverage.
- Before each commit run `mise run test --dots`, `mise run ts:check`, `mise run lint` and `git diff --check`. Review the staged diff. Record each commit SHA in the handoff.
- To inspect an earlier version, use a separate worktree with a disposable database. To undo changes on this branch, use `git revert` newest first. See step 7 for database rollback.

## Commit sequence

### 1. Fix conversation order

In `src/domains/messages/index.ts`, order by `createdAt DESC, id DESC` before applying the limit and reversing. Correct the backwards expectation in `telegram-flow.test.ts`.

Verify equal timestamps explicitly. Claude must receive the older question, its answer, then the current question. With a limit of two, the query must retain the newest two rows.

### 2. Send only completed replies

In `src/plugins/telegram/tool-loop.ts`, remove `earlierText`, `finalText`, `hasFailures` and `replied`. Return a discriminated result carrying outcomes and either completed text or a stop reason. Use early returns. Keep the first network failure on the existing error path. Preserve completed writes on later failures.

Keep four tool rounds and one forced text request. Execute calls sequentially, replay the exact assistant blocks and send one ordered user message containing every result. Keep system and tools stable. Treat refusal and truncation as terminal, including text-only truncation.

Verify a skipped duplicate followed by empty text never sends or stores the pre-tool claim “I saved a new note.” Verify fallback after a real save reports the saved change. Assert zero writes from refused, truncated or over-limit calls.

### 3. Make the footer reflect actual writes

In `src/domains/tools.ts` and `src/plugins/telegram/footer.ts`, keep one flat list of outcomes. Carry call ID, content, API error status and write counts. Keep result formatting pure. Remove `isCorrected` and the scan across later rounds.

Count successful writes and failed write attempts, including missing targets. Skips, searches and input validation contribute zero. Still return validation and search errors to Claude. Show counts for failed writes, fallback after writes and debug mode. Keep the footer out of history.

Verify failed delete #99 followed by successful delete #1 shows one change and one failure. Invalid input followed by a valid save yields a clean reply. A failed search alone produces no write footer.

### 4. Define each tool once

In `src/domains/{memory,metrics}/tools.ts`, colocate each name, description, strict Zod schema and typed executor. Derive the advertised definitions and dispatcher from those same six entries. Validate once. Handle unknown names once, including inherited object keys. Remove redundant parser types, switches and Telegram routing in `run-call.ts` as they become unnecessary.

Keep validation and formatting pure. Bind the domain operations, logger and request context at the edge. Keep database errors as values and expose only safe summaries to Claude.

Verify the generated definitions have strict mode, closed nested objects, required fields and integer IDs. In one response make the first write fail and the second succeed. Assert both result IDs, contents, error flags, persisted rows and Telegram output.

### 5. Make prompt construction explicit

Move the memory list, omitted count, intake decision and metrics section from `handleMessage` into a pure prompt builder. Pass today's date from the handler. Tell Claude to search for missing information even when nothing needs saving.

Verify intake uses the total memory count. Seed a memory outside the prompt window, assert the search result contains its actual ID and text, then edit that ID and verify the persisted change. Inspect the exact tool result in the next request. A scripted response proves the protocol. Step 9 checks model choice.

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

Use `telegram-flow.test.ts` and the existing SQLite harness as the primary specification. Expose typed captured requests in `tests/fixtures/mocks.ts`. Remove the second scripted loop harness once its distinct cases are covered. Keep direct tests for pure rules and SQLite behavior. Drop obsolete parser tests, exact log counts and redundant LLM block tests.

- Keep the 60-row search limit test. Remove the one-row clamp claim.
- Start date-clearing tests with a dated row and read back both date and text.
- Seed `lastModified` on insert with recency opposite to ID order. The update trigger overwrites supplied timestamps. Test ties separately.
- Assert invalid writes leave seeded data intact. Assert a later conversation contains ordered text only, including the current user message last.

For each removed scenario, identify the surviving assertion or the retired behavior. A useful check is whether breaking the behavior would fail that assertion.

### 9. Verify model behavior and condense the original plan

Run the normal checks and smoke-test with `mise run dev` using isolated test data. With configured model access, run synthetic conversations against the configured model and a fake Telegram sender. Check ordinary chat, saving, recall outside the prompt, correction and failed saves. Record actual tool choices, resulting rows and reply accuracy. Report any unrun live cases separately.

In a new commit, shorten `docs/tool-calling-plan.md` to the chosen protocol, persistence rules, failure policy, search behavior and rollout steps. Include the manual replacement of old XML prompt overrides. Clearing the dashboard field preserves its existing value. Keep the original design accessible at `025d419`.
