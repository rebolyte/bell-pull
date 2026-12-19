# Telegram chat with tool calls

Telegram chat uses Anthropic tool calls instead of XML tags in the reply. The original design,
including the teddygram comparison and the rejected options, is at commit `025d419`
(`git show 025d419:docs/tool-calling-plan.md`).

## Protocol

`handleMessage` stores the user message, loads memories, ordered history and top metrics, then runs
`answer` (`src/plugins/telegram/chat.ts`), a loop over three states: `askClaude`, `runTools` and
`done`. Only the completed reply or a fallback reaches Telegram
and history.

- One request per round: `llm.generate` with the same system prompt and six strict tool definitions
  every time, `cache: true`, default effort `low`, model from `ANTHROPIC_MODEL` (default
  `claude-haiku-5-5`). No `temperature`, no prefill, no `thinking` override.
- Tools: `search_memories`, `create_memories`, `edit_memories`, `delete_memories`,
  `record_metrics`, `delete_metrics`. Each lives in `src/plugins/telegram/tools/` with its schema,
  description, executor and result text. Adding a tool is one entry in the memory or metrics list.
- Stop reasons are checked before any call runs. `refusal` sends the refusal message,
  `max_tokens` sends the fallback. Neither executes tool calls.
- Tool calls run sequentially. The next request replays the exact assistant content blocks
  (thinking included) and one user message holding every `tool_result` in call order.
- At most four tool rounds. The fifth request sets `tool_choice: { type: "none" }`. A tool call
  there sends the fallback.
- Tool calls and results are not stored. History is rebuilt from the `messages` table as plain
  text, ordered by `createdAt DESC, id DESC` before the limit, so equal timestamps keep order.

## Tool results

- Unknown tool names (including `toString`) and invalid input return `is_error` results and write
  nothing. Schemas are strict objects; importer-only fields (`externalId`, `source`) are not
  accepted.
- Results are safe text: ids, dates, statuses. Database errors say `database error, ...` and never
  include driver detail (logged only).
- A response of only failed items is an `is_error` result. Mixed results are not.
- Searches and skipped duplicates count as zero changes and zero failures.

## Persistence rules

- **Memories** (`createMemories`): ordinary memories are unique by source, date and text, where
  null source or date is distinct from an empty string. One
  `INSERT ... ON CONFLICT DO NOTHING ... RETURNING` returns only the saved rows, so duplicates (stored
  or repeated within the batch) are the difference, and the model is told how many were already
  stored. Importer rows with an
  `externalId` still upsert on `(source, externalId)` and count as saved with the same id.
- **Memory edits and deletes** report `updated` / `deleted` / `not found` per id, in input order.
  Edits run one at a time, so a failed edit does not stop the next.
  Duplicate delete ids in one call are collapsed.
- **Metrics** (`metrics.record`): the date defaults to today (the chat's local date) before
  deduplication; last value wins per date, metric and source. The returned effective entries drive
  the summary and the count. `delete_metrics` deletes across all sources and reports how many rows
  went; a missing target is a failed attempt.
- The `lastModified` trigger overwrites supplied values on update. FTS triggers keep
  `memories_fts` in sync.

## Failure policy

| Situation | Result |
| --- | --- |
| First request fails | Error goes to the existing bot error path |
| Later request fails after writes | Rows stay. Fallback with the counts |
| Refusal, truncation, or calls after the cap | No calls run. Fallback |
| A tool throws | `is_error` result saying the outcome is unknown. Other calls still run. Counts as failed unless read-only |
| Blank final text | Fallback. Pre-tool text is never sent |
| Database error on one write | `is_error` result for that call. Other calls still run |
| Delivery fails | Retries only the Telegram send, never a tool write |

Footer (`_N changes saved, M failed_`) shows whenever any write failed, on every fallback, and for
successful writes only at `LOG_LEVEL=debug`. It is never stored in history.

## Search behavior

- `search_memories` takes `query`, `from`, `to`, `limit`. At least one of query, from, to is
  required. Dates are `yyyy-MM-dd`, inclusive, matched on the first 10 characters of the memory
  date. Undated memories never match a range.
- Query text becomes quoted terms joined with `OR` (`toFtsQuery`). Non-letter and non-digit
  characters split terms, one-character tokens are dropped, so model text is never FTS syntax. A
  query that cleans to nothing falls back to the range; with no range the result is empty.
- FTS5 table `memories_fts` (migration `0006_memories_search_and_uniqueness`, porter stemming) indexes text and tags, ordered by
  `bm25`. Range only orders by date, then id.
- `limit` defaults to 20 and is capped at 50. Values below one are clamped to one in code.
- Prompt memories: under `memoryInlineThreshold` (default 200) all are listed. At or above it, dated
  memories from `memoryDaysBack` (7) to `memoryDaysAhead` (14) days plus the `memoryRecentUndated`
  (50) most recently modified undated ones. The prompt states how many were omitted and tells the
  model to use `search_memories`. Intake mode applies when listed plus omitted is under 25.

## Rollout

1. **Replace old prompt overrides by hand.** A stored `systemPrompt` override still contains the XML
   tag instructions and would make the model write tags. Clearing the field in the dashboard does
   not reset it: empty values are dropped from the form (`parseFormToConfig`) and the merge keeps
   the existing stored value. Paste the new default (`DEFAULT_SYSTEM_PROMPT`, which uses
   `{{memories}}`, `{{topMetrics}}`, `{{date}}`) into the field, or remove the `systemPrompt` key
   from the telegram row in `plugin_configs` with SQL. Do this at deploy, before sending messages.
2. **Check for duplicate memories before migrating.** Migration 0006 refuses to run if ordinary
   memories (no `external_id`) repeat the same source, date and text. It throws
   `Resolve duplicate memory IDs before migrating: <ids> / <ids>`. Rows are untouched. Decide which
   to keep, delete the rest by hand, rerun. To preview:

   ```sql
   SELECT group_concat(id ORDER BY id) FROM memories WHERE external_id IS NULL
   GROUP BY source, date, text HAVING count(*) > 1;
   ```

3. **Migrate.** `bun migrate.ts` backs up the database to `<name>.backup-<UTC stamp>.db` first
   (`VACUUM INTO`); `--dev` skips the backup. One migration, `0006_memories_search_and_uniqueness`,
   runs the duplicate check, then adds the FTS table, triggers and backfill and the nullable-key
   unique index, all in one transaction.
4. **Verify.** Send a chat message, a save, a recall for a memory outside the prompt, a correction.
   Check the rows and the Telegram reply.

### Databases that ran the earlier migrations

This branch once shipped the same schema as two migrations, `0006_memories_fts` and
`0007_memory_uniqueness`. They no longer exist, and the combined migration has a new name on
purpose: a database that already ran `0006_memories_fts` would otherwise skip the unique index
silently. With the new code, Kysely instead stops with a missing-migration error. Any database that
ran either old migration must be rolled back with the old files first:

1. Back up the database.
2. Check out the old migrations (`git checkout 8f56c33`) and run
   `mise exec -- bun migrate.ts down` once per old migration applied (0007 first, if it ran, then
   0006). Check `SELECT name FROM kysely_migration` ends at `0005_memories_trigger_and_cron_log`.
3. Check out the new code and run `mise exec -- bun migrate.ts`.

### Database rollback

Git revert leaves SQLite state in place. The old code at `eae320c` or earlier still writes against
the new schema, but a concurrent identical undated create then fails with a unique-constraint
`db` error instead of being skipped (one row is still kept). To undo a deployed migration:

1. Back up the database (`bun migrate.ts` does this unless `--dev`).
2. Run `bun migrate.ts down` while the migration file exists and is the latest executed. It drops
   the unique index, the FTS triggers and the FTS table in one transaction.
3. Then revert the code commit (`git revert`, newest first). Never reset or force-push.
