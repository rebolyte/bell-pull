# Integration tests

Status: built (harness in `tests/harness/`). `telegram-chat.test.ts`, dashboard settings tests and the
briefing job test use it. `telegram-flow.test.ts` moves to it with tool calling (#21); `llm.test.ts`
and the domain tests stay direct.

## Goal

Verify most behavior through the two places people use the app: Telegram chat and dashboard forms.
The harness exposes data and actions, not a test language. Tests use plain `expect`.

## Harness

`startApp(opts)`: real container and both Hono apps on in-memory SQLite, crons off.

| Option | Meaning |
| --- | --- |
| `claude` | Responses Claude gives, in order: a string, a message, or an `Error`. Running out is an `Error` |
| `settings`, `memories`, `metrics` | Seed data |
| `memory` | Replace domain methods (failure injection) |
| `failSends` | Telegram sends to fail first |

| Returned | Meaning |
| --- | --- |
| `send(text, chatId?)` | Posts a real update to `/webhook/telegram` |
| `requests` | Requests Claude received |
| `telegram.sent`, `telegram.attempts` | Texts sent (a wrong chat or method is marked in the text), send attempts |
| `dashboard.save(plugin, changes)` | Loads the settings page, changes fields, submits the whole form as a browser would. Returns the flash (`saved`, `error`) |
| `dashboard.runJob(plugin, job)` | Uses the "run now" route. Returns the job error or `null` |
| `memories()`, `metrics()`, `chat()`, `settings(plugin)` | Stored data |
| `db`, `container` | Escape hatches: raw SQL, closing the db |

Claude helpers (`claude.ts`): `turn(...parts)` builds a tool-use response (thinking, text, calls),
`call(tool, input)`, `stop(reason, text)`, `toolResults(request)` reads the results the app sent back.

```ts
await using app = await startApp({
  memories: [{ id: 7, text: "Dentist" }],
  claude: [turn(call("edit_memories", { edits: [{ id: 7, text: "Dentist at noon" }] })), "Updated, sir."],
});

await app.send("Move dentist to noon");

expect(toolResults(app.requests[1])).toMatchObject([{ text: "updated #7", error: false }]);
expect(app.telegram.sent).toEqual(["Updated, sir."]);
expect(await app.memories()).toMatchObject([{ id: 7, text: "Dentist at noon" }]);
```

API protocol (exact replay with thinking, results in call order, fixed system/tools/cache,
`tool_choice: none` on the fifth request) is asserted in dedicated tests, not on every request.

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
