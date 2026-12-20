# Message history in daily briefing and weekly retrospective

## Goal

Both jobs see only memories (and metrics). Give them recent chat, yours and the bot's, so they can follow up on open matters and avoid repeating themselves.

## Messages domain (`src/domains/messages/index.ts`)

- `getMessagesSince({ chatId, since, limit = 100 })`: `since` is a luxon `DateTime`, converted to UTC to match `created_at` (`yyyy-MM-dd HH:mm:ss`). Newest `limit` rows at or after `since`, returned oldest first; ties broken by id.
- `formatMessagesForPrompt(messages, timezone)`: pure. One `[yyyy-MM-dd HH:mm] Name: text` entry per message, bot labelled `You`. Empty: `No recent messages.`

## Jobs

- Briefing: `since` = start of yesterday.
- Retro: `since` = start of the existing `from` date (today minus 6 days).
- Both read the chat they send to. A failed read fails the job.

## Prompts

- `{{messages}}` added to both default prompts and the dashboard variable hints.
- Substituted last, so `{{memories}}` etc. inside a chat message is not expanded.

```
Recent conversation with your employer, for background ("You" is you):

{{messages}}

Use it to follow up on open matters. If it conflicts with the memories, trust the memories. Do not repeat fun facts, greetings or remarks from your earlier messages.
```

The retro omits the last sentence: the week's briefings are in its transcript, and it should still review what they mentioned.

## Decisions

- Variable only, no automatic append: saved prompts override defaults, so **add the snippet to both saved prompts in the dashboard, per environment**. Until then nothing changes there.
- Text transcript, not chat turns: keeps timestamps, does not invite the model to continue the chat.
- Windows and cap are constants, not settings. No migration.
- DB read at the edge; formatting and prompt building pure.

## Tests

- Domain: window boundary across timezones, cap keeps newest, other chats excluded, format, empty.
- Jobs: recent messages reach the prompt, older ones do not; template without `{{messages}}` still works; placeholders in chat text are not expanded.
