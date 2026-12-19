import { describe, expect, it } from "bun:test";
import cron from "node-cron";
import { makeFakeClaude, SENDER } from "./fake-claude.ts";
import { parseForm, submission } from "./html-form.ts";
import { parseTurn } from "./script.ts";
import { calls, gets, replies, says, startApp, user } from "./index.ts";

const failure = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected the conversation to fail, but it passed");
};

const search = [user("Find tea"), calls("search_memories", { query: "tea" })];

describe("conversations", () => {
  it("pass when the app does what the script says", async () => {
    await using app = await startApp({ memories: [{ id: 1, text: "Tea at four" }] });

    await app.telegram.conversation(
      ...search,
      gets(/\[ID: 1\] - Tea at four/),
      says("Tea at four, sir."),
    );
  });

  it("fail when a tool result is not scripted", async () => {
    await using app = await startApp({ memories: [{ id: 1, text: "Tea at four" }] });

    const message = await failure(app.telegram.conversation(...search, says("Tea at four, sir.")));

    expect(message).toContain("Conversation (- expected, + actual):");
    expect(message).toContain('  calls("search_memories", {"query":"tea"})');
    expect(message).toMatch(/\+ gets\("[^"]*Tea at four[^"]*"\)/);
  });

  it("fail when the script has steps left", async () => {
    await using app = await startApp();

    const message = await failure(
      app.telegram.conversation(user("Hello"), says("Good day."), says("And another.")),
    );

    expect(message).toContain('  says("Good day.")');
    expect(message).toContain('- says("And another.")');
  });

  it("fail when Claude is asked again after the script ends", async () => {
    await using app = await startApp();

    const message = await failure(
      app.telegram.conversation(user("Hello"), calls("search_memories", { query: "x" })),
    );

    expect(message).toContain("+ <unexpected extra request to Claude>");
  });

  it("fail when a tool result differs", async () => {
    await using app = await startApp({ memories: [{ id: 1, text: "Tea at four" }] });

    const message = await failure(
      app.telegram.conversation(...search, gets("nothing"), says("Tea at four, sir.")),
    );

    expect(message).toContain('- gets("nothing")');
    expect(message).toMatch(/\+ gets\("[^"]*Tea at four[^"]*"\)/);
  });

  it("fail when Telegram receives something else", async () => {
    await using app = await startApp();

    const message = await failure(
      app.telegram.conversation(user("Hello"), says("Good day."), replies("Good evening.")),
    );

    expect(message).toContain('- replies("Good evening.")');
  });

  it("need a reply entry for what Telegram gets when it differs from Claude's text", async () => {
    await using app = await startApp({ messages: [] });

    const message = await failure(
      app.telegram.conversation(
        user("Hello"),
        calls("delete_memories", { ids: [99] }),
        gets("not found: #99"),
        says("Done."),
      ),
    );

    expect(message).toContain('+ replies("Done.\\n\\n_1 failed_")');
  });
});

describe("fake Claude", () => {
  const request = (messages: unknown[], system = "system") =>
    ({
      model: "m",
      max_tokens: 1,
      messages,
      system,
      tools: [],
      cache_control: { type: "ephemeral" },
    }) as never;

  const drive = async (
    script: ReturnType<typeof parseTurn>,
    next: (assistant: unknown[]) => unknown[][],
  ) => {
    const claude = makeFakeClaude();
    claude.begin(script, { cached: true });
    const first = [{ role: "user", content: `${SENDER} says: go` }];
    const response = await claude.client.messages
      .stream(request(first), undefined as never)
      .finalMessage();
    for (const messages of next(response.content)) {
      await claude.client.messages
        .stream(request(messages), undefined as never)
        .finalMessage()
        .catch(() => {});
    }
    return claude.end().violations;
  };

  const script = parseTurn([
    user("go"),
    calls("search_memories", { query: "a" }),
    calls("search_memories", { query: "b" }),
    gets("a"),
    gets("b"),
    says("done"),
  ]);
  const first = { role: "user", content: `${SENDER} says: go` };
  const results = (...ids: string[]) => ({
    role: "user",
    content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: id })),
  });

  it("accepts a faithful replay", async () => {
    const violations = await drive(script, (assistant) => [
      [first, { role: "assistant", content: assistant }, results("toolu_1", "toolu_2")],
    ]);
    expect(violations).toEqual([]);
  });

  it("rejects a dropped tool result, reordered results and an unthought replay", async () => {
    const dropped = await drive(script, (assistant) => [
      [first, { role: "assistant", content: assistant }, results("toolu_1")],
    ]);
    expect(dropped.join("\n")).toContain("no tool_result for toolu_2");
    expect(dropped.join("\n")).toContain('calls("search_memories", {"query":"b"})');

    const reordered = await drive(script, (assistant) => [
      [first, { role: "assistant", content: assistant }, results("toolu_2", "toolu_1")],
    ]);
    expect(reordered.join("\n")).toContain("out of order");

    const unthought = await drive(script, (assistant) => [
      [
        first,
        {
          role: "assistant",
          content: assistant.filter((b) => (b as { type: string }).type !== "thinking"),
        },
        results("toolu_1", "toolu_2"),
      ],
    ]);
    expect(unthought.join("\n")).toContain("not replayed exactly");
  });

  it("rejects a system prompt that changes between rounds", async () => {
    const claude = makeFakeClaude();
    claude.begin(script, { cached: true });
    const response = await claude.client.messages
      .stream(request([first]), undefined as never)
      .finalMessage();
    const messages = [
      first,
      { role: "assistant", content: response.content },
      results("toolu_1", "toolu_2"),
    ];
    await claude.client.messages
      .stream(request(messages, "different"), undefined as never)
      .finalMessage();

    expect(claude.end().violations).toContain("system prompt changed between rounds");
  });

  it("rejects history that is not attributed to the sender", () => {
    const claude = makeFakeClaude();
    claude.begin(parseTurn([user("go"), says("ok")]), { cached: true });
    void claude.client.messages.stream(
      request([{ role: "user", content: "hi" }, first]),
      undefined as never,
    );

    expect(claude.end().violations.join("\n")).toContain('lacks "TestUser says: "');
  });
});

describe("form parsing", () => {
  it("builds the submission a browser would send", async () => {
    const html = `
      <form class="settings-form">
        <input type="text" name="plain" value="a &amp; b">
        <input type="number" name="count" value="3">
        <input type="checkbox" name="on" checked>
        <input type="checkbox" name="off">
        <input type="text" value="nameless">
        <input type="text" name="locked" value="x" disabled>
        <select name="mode"><option value="a">A</option><option value="b" selected>B</option></select>
        <select name="first"><option>One</option><option>Two</option></select>
        <textarea name="note">Line &lt;1&gt;
two</textarea>
        <fieldset disabled>
          <legend><input type="checkbox" name="toggle" checked></legend>
          <input type="text" name="inside" value="y">
        </fieldset>
        <button type="submit" name="save">Save</button>
      </form>
      <form><input name="elsewhere" value="z"></form>`;

    const controls = await parseForm(html);

    expect(submission(controls)).toEqual([
      ["plain", "a & b"],
      ["count", "3"],
      ["on", "on"],
      ["mode", "b"],
      ["first", "One"],
      ["note", "Line <1>\ntwo"],
      ["toggle", "on"],
    ]);
    expect(controls.map((c) => c.name)).toContain("off");
  });
});

describe("dashboard", () => {
  it("saves the whole form, keeps what was not changed and reads settings back", async () => {
    await using app = await startApp({
      settings: { telegram: { memoryInlineThreshold: 1, apology: "So sorry." } },
    });

    await app.dashboard.save("telegram", { memoryDaysBack: 3 });

    expect(await app.dashboard.settings("telegram")).toMatchObject({
      memoryDaysBack: 3,
      memoryInlineThreshold: 1,
      apology: "So sorry.",
      "telegram-send-daily-briefing-enabled": true,
    });
    expect([...cron.getTasks().values()].map((task) => task.name)).not.toContain(
      "telegram-send-daily-briefing",
    );
  });

  it("turns a cron job off with its checkbox", async () => {
    await using app = await startApp();

    await app.dashboard.save("telegram", { "telegram-send-daily-briefing-enabled": false });

    expect(await app.dashboard.settings("telegram")).toMatchObject({
      "telegram-send-daily-briefing-enabled": false,
    });
    await expect(app.dashboard.save("telegram", { briefingPrompt: "x" })).rejects.toThrow(
      "disabled",
    );
  });

  it("surfaces a rejected save and an unknown field", async () => {
    await using app = await startApp();
    const before = await app.dashboard.settings("telegram");

    await expect(app.dashboard.save("telegram", { memoryDaysBack: -1 })).rejects.toThrow(
      /Saving telegram settings failed: .*/,
    );
    await expect(app.dashboard.save("telegram", { nope: 1 })).rejects.toThrow('no field "nope"');
    expect(await app.dashboard.settings("telegram")).toEqual(before);
  });

  it("runs a cron job through the dashboard and checks what Telegram receives", async () => {
    await using app = await startApp({ memories: [{ text: "Likes tea" }] });

    await app.dashboard.runJob("telegram-send-daily-briefing", says("Good morning, sir."));

    const message = await failure(
      app.dashboard.runJob(
        "telegram-send-daily-briefing",
        says("Good morning, sir."),
        replies("Hello"),
      ),
    );
    expect(message).toContain('- replies("Hello")');
  });
});
