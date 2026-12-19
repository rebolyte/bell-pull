# Declarative integration tests

Status: built (harness in `tests/harness/`). Telegram flow tests and dashboard settings tests use it;
`llm.test.ts` and the domain tests stay direct. Production changes below are done.

## Goal

Verify most behavior through the two places people use the app: Telegram chat and dashboard forms.
Tests state the conversation or form change and its outcome. The harness checks the plumbing.

Today `telegram-flow.test.ts` builds raw Anthropic responses, calls `handleMessage` with a fake
context, then digs through `mockAnthropic.requests`. Rule for the new harness: if a test needs the
raw request, the vocabulary is missing a word. Exception: `llm.test.ts`, where the request format is
the subject.

## Telegram

The conversation is both script and assertion:

```ts
it("finds an unlisted memory and edits it", async () => {
  await using app = await startApp({
    settings: { telegram: { memoryInlineThreshold: 1, memoryRecentUndated: 0 } },
    memories: [lunch, { id: 7, text: "Dentist", date: "2020-01-01" }],
  });

  await app.telegram.conversation(
    user("Move dentist to noon"),
    calls("search_memories", { query: "dentist" }),
    gets(/\[ID: 7\]/),
    calls("edit_memories", { edits: [{ id: 7, text: "Dentist at noon" }] }),
    gets("updated #7"),
    says("Updated, sir."),
  );

  expect(await app.memories()).toMatchObject([lunch, { id: 7, text: "Dentist at noon" }]);
});
```

| Step | Meaning |
| --- | --- |
| `user(text)` | Posts a real update to `/webhook/telegram` |
| `calls(tool, input)` | Fake Claude calls a tool. Adjacent `calls` are one response |
| `gets(text or regex)` | Non-error tool result the app must send back. One per call, in order |
| `getsError(text or regex)` | Same, for an error result. Mixes freely with `gets` |
| `says(text)` | Fake Claude's final text, which must also reach Telegram |
| `replies(text)` | What Telegram receives when it differs from Claude's text: footer, apology, fallback |
| `refuses()`, `cutOff()`, `apiFails()` | Fake Claude's failure modes |
| `ignored()` | The app deliberately sends nothing (slash commands, strangers) |
| `stranger(text)` | Like `user`, but from another chat ID. Must be followed by `ignored()` |

A user turn must end in `says`, `replies` or `ignored`, so a silent failure cannot pass. `runJob` may
end in `apiFails()` with nothing sent, but then the job's failure surfaces as a rejected promise.

A mismatch prints expected and actual conversations as a diff.

| Today | Instead |
| --- | --- |
| `requests` length | Implied: an extra or missing request fails |
| `requests[0].messages[0]`, current message | `user("...")` |
| `requests[0].messages`, history | `expect(app.claude.saw.history).toEqual([user("hi"), says("Hello, sir.")])` |
| Searching the system prompt for memories | `expect(app.claude.saw.memories).toEqual(["Lunch"])` |
| Matching `tool_use_id`s, replayed blocks | Checked by the fake Claude in every test |

`saw` describes the first request of the latest turn: `history`, `memories`, `omitted` (memories stored
but not listed), `metrics`, `today` and `intake`. Only tests about context need it.

## Dashboard

```ts
await app.dashboard.save("telegram", { memoryDaysBack: 3 });
expect(await app.dashboard.settings("telegram")).toMatchObject({ memoryDaysBack: 3 });

await app.dashboard.runJob("telegram-send-daily-briefing", says("Good morning, sir."));
```

- `save` loads the settings page, changes the given fields and submits the whole form, as a browser
  would. An unchecked box means off and a blank field keeps its old value, so a partial post would
  test something else.
- `settings` reads the stored config.
- `runJob` uses the existing "run now" route, which covers cron jobs. Optional steps script the Claude
  call the job makes (`says`, `replies`, `apiFails`); with none, Claude must not be called.

## Harness

- `startApp({ settings, memories, messages })`: real container and both Hono apps on in-memory
  SQLite, seeded from plain data, crons off. Failure injection is plain options: `sql` (triggers),
  `memory` (replace domain methods), `failSends` (number of Telegram sends to fail first).
- Strict fake Claude. Every test fails if:
  - a tool call lacks a matching result, or results are out of order
  - assistant blocks, thinking included, are not replayed exactly
  - the system prompt or tools change between rounds
  - `tool_choice` is anything but unset, except `{ type: "none" }` on the fifth request
  - the script runs out or has steps left (today's mock repeats its last response)
- Saved data and settings keep plain `expect`. No given/when/then layer.
- The harness gets a few tests of its own, mainly that a wrong conversation fails.

## Production changes

- The Telegram plugin builds its own `Bot` in `init` and in the briefing job. The bot factory and the
  retry policy are injected through the container (`container.telegram`), also for the retrospective
  job and the chat handlers.
- Saving settings always registers cron jobs (`routes/dashboard/plugins.tsx`,
  `services/plugins-rpc.ts`), even when the server started with `enableCrons: false`. Both now
  respect it. `makeApiRoutes` builds its Hono app per call so the flag is not shared between apps.

## What to test where

- Telegram or dashboard: anything a user could notice.
- Directly: search edge cases, dedupe, migrations, cost tiers. Many inputs, clearer as small tables.
- Neither: whether the real model picks the right tool. Needs a small live check, run separately.

## Order

1. Production changes, then `startApp` and the conversation vocabulary.
2. Convert the featured test and one history test. Stop and check the vocabulary holds up.
3. Convert the rest of `telegram-flow.test.ts`.
4. Add dashboard tests.
5. Delete lower-level tests made redundant. Break the code deliberately, before and after, to
   confirm the same regressions are caught. Done: little was redundant; the briefing prompt tests,
   chunking, footer and middleware tests stay direct.
