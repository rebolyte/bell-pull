import { describe, expect, it } from "bun:test";
import cron from "node-cron";
import { DEFAULT_APOLOGY } from "../../src/plugins/telegram/prompt.ts";
import { makeFakeClaude, SENDER } from "./fake-claude.ts";
import { parseForm, submission } from "./html-form.ts";
import {
  apiFails,
  calls,
  cutOff,
  gets,
  getsError,
  ignored,
  parseTurn,
  refuses,
  replies,
  says,
  startApp,
  user,
} from "./index.ts";

const failure = async (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => {
      throw new Error("expected the conversation to fail, but it passed");
    },
    (error: Error) => error.message,
  );

const changes = (message: string) =>
  message
    .split("\n")
    .filter((line) => /^[-+] +"/.test(line))
    .map((line) => line.replace(/^([-+]) +"(.*)",?$/, "$1 $2"));

const tea = { memories: [{ id: 1, text: "Tea at four" }] };
const search = [user("Find tea"), calls("search_memories", { query: "tea" })];
const found = /\[ID: 1\] - Tea at four/;

describe("conversations", () => {
  it("pass when the app does what the script says", async () => {
    await using app = await startApp(tea);

    await app.telegram.conversation(...search, gets(found), says("Tea at four, sir."));
    await app.telegram.conversation(user("/nope"), ignored());
  });

  it("show a missing, extra or different step as a diff", async () => {
    await using app = await startApp(tea);

    const missing = await failure(app.telegram.conversation(...search, says("Tea at four.")));
    expect(changes(missing)).toEqual([expect.stringMatching(/^\+ gets\(/)]);
    const wrong = await failure(
      app.telegram.conversation(...search, gets("nothing"), says("Tea at four.")),
    );
    expect(changes(wrong)).toEqual(['- gets("nothing")', expect.stringMatching(/^\+ gets\(/)]);
    const leftover = await failure(
      app.telegram.conversation(user("Hello"), says("Good day."), says("And another.")),
    );
    expect(changes(leftover)).toEqual(['- says("And another.")', '+ replies("Good day.")']);
    const extra = await failure(
      app.telegram.conversation(
        user("Hello"),
        calls("search_memories", { query: "x" }),
        replies("x"),
      ),
    );
    expect(changes(extra)).toEqual(
      expect.arrayContaining(["+ <unexpected extra request to Claude>"]),
    );
  });

  it("separate error results from successful ones", async () => {
    await using app = await startApp();
    const invalid = [user("Search"), calls("search_memories", {})];

    await app.telegram.conversation(...invalid, getsError(/invalid input/), says("Sorry."));
    const message = await failure(
      app.telegram.conversation(...invalid, gets(/invalid input/), says("Sorry.")),
    );

    expect(changes(message)).toEqual([
      "- gets(/invalid input/)",
      expect.stringMatching(/^\+ getsError\(/),
    ]);
  });

  it("fail when Telegram receives the wrong text, a footer nobody scripted or nothing", async () => {
    await using app = await startApp();
    const failed = [calls("delete_memories", { ids: [99] }), getsError("not found: #99")];

    const wrong = await failure(
      app.telegram.conversation(user("Hi"), says("Good day."), replies("Evening.")),
    );
    expect(changes(wrong)).toEqual(['- replies("Evening.")', '+ replies("Good day.")']);
    const footer = await failure(app.telegram.conversation(user("Hi"), ...failed, says("Done.")));
    expect(changes(footer)).toEqual(['+ replies("Done.\\n\\n_1 failed_")']);
    const silent = await failure(app.telegram.conversation(user("/nope"), says("x")));
    expect(changes(silent)).toEqual(expect.arrayContaining(["+ <nothing sent to Telegram>"]));
  });

  it("refuse scripts whose turn can end without a Telegram reply", async () => {
    await using app = await startApp();

    for (const ending of [refuses(), cutOff(), apiFails()]) {
      await expect(app.telegram.conversation(user("Hello"), ending)).rejects.toThrow(
        "must end with says(...), replies(...) or ignored()",
      );
    }
    await app.telegram.conversation(
      user("Hello"),
      apiFails(),
      replies(`${DEFAULT_APOLOGY} I am experiencing some difficulty processing your request.`),
    );
  });
});

describe("fake Claude", () => {
  const request = (messages: unknown[], system = "system") =>
    ({ messages, system, tools: [], cache_control: { type: "ephemeral" } }) as never;
  const first = { role: "user", content: `${SENDER} says: go` };
  const results = (...ids: string[]) => ({
    role: "user",
    content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: id })),
  });
  const script = parseTurn([
    user("go"),
    calls("search_memories", { query: "a" }),
    calls("search_memories", { query: "b" }),
    gets("a"),
    gets("b"),
    says("done"),
  ]);

  const problems = async (
    second: (assistant: unknown[]) => unknown[],
    system = "system",
    history: unknown[] = [],
  ) => {
    const claude = makeFakeClaude();
    claude.begin(script, true);
    const { stream } = claude.client.messages;
    const response = await stream(request([...history, first]), undefined as never).finalMessage();
    await stream(request(second(response.content), system), undefined as never).finalMessage();
    return claude.end().problems.join("\n");
  };
  const replay = (assistant: unknown[], ...ids: string[]) => [
    first,
    { role: "assistant", content: assistant },
    results(...ids),
  ];

  it("accepts a faithful replay", async () => {
    expect(await problems((a) => replay(a, "toolu_1", "toolu_2"))).toBe("");
  });

  it("rejects a dropped result, reordered results and a replay without thinking", async () => {
    expect(await problems((a) => replay(a, "toolu_1"))).toContain("no tool_result for toolu_2");
    expect(await problems((a) => replay(a, "toolu_2", "toolu_1"))).toContain("out of order");
    const unthought = (a: unknown[]) =>
      replay(
        a.filter((b) => (b as { type: string }).type !== "thinking"),
        "toolu_1",
        "toolu_2",
      );
    expect(await problems(unthought)).toContain("not replayed exactly");
  });

  it("rejects a wrong tool_choice for the round", async () => {
    const claude = makeFakeClaude();
    claude.begin(script, true);
    const forbidden = { ...(request([first]) as object), tool_choice: { type: "none" } } as never;
    await claude.client.messages.stream(forbidden, undefined as never).finalMessage();

    expect(claude.end().problems.join("\n")).toContain("tool_choice on request 1");
  });

  it("rejects a system prompt that changes and unattributed history", async () => {
    expect(await problems((a) => replay(a, "toolu_1", "toolu_2"), "other")).toContain(
      "system prompt changed",
    );
    const history = [{ role: "user", content: "hi" }];
    expect(await problems((a) => replay(a, "toolu_1", "toolu_2"), "system", history)).toContain(
      'lacks "TestUser says: "',
    );
  });
});

describe("form parsing", () => {
  it("builds the submission a browser would send", async () => {
    const html = `
      <form class="settings-form">
        <input type="text" name="plain" value="a &amp; b">
        <input type="checkbox" name="on" checked>
        <input type="checkbox" name="off">
        <input type="text" value="nameless">
        <select name="mode"><option value="a">A</option><option value="b" selected>B</option></select>
        <select name="first"><option value="x">X</option><option value="y">Y</option></select>
        <textarea name="note">Line &lt;1&gt;</textarea>
        <fieldset disabled>
          <legend><input type="checkbox" name="toggle" checked></legend>
          <input type="text" name="inside" value="y">
        </fieldset>
      </form>
      <form><input name="elsewhere" value="z"></form>`;

    const controls = await parseForm(html);

    expect(submission(controls)).toEqual([
      ["plain", "a & b"],
      ["on", "on"],
      ["mode", "b"],
      ["first", "x"],
      ["note", "Line <1>"],
      ["toggle", "on"],
    ]);
    expect(controls.map((c) => c.name)).toContain("off");
  });
});

describe("dashboard", () => {
  it("saves the whole form, keeps what was not changed and schedules nothing", async () => {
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
    expect([...cron.getTasks().values()].map((t) => t.name)).not.toContain(
      "telegram-send-daily-briefing",
    );
  });

  it("surfaces a rejected save, an unknown field and a disabled field", async () => {
    await using app = await startApp();

    await expect(app.dashboard.save("telegram", { memoryDaysBack: -1 })).rejects.toThrow(
      "Saving telegram settings failed",
    );
    await expect(app.dashboard.save("telegram", { nope: 1 })).rejects.toThrow('no field "nope"');
    await app.dashboard.save("telegram", { "telegram-send-daily-briefing-enabled": false });
    await expect(app.dashboard.save("telegram", { briefingPrompt: "x" })).rejects.toThrow(
      "disabled",
    );
  });

  it("runs a job and checks what Telegram receives or how the job fails", async () => {
    await using app = await startApp();
    const job = "telegram-send-daily-briefing";

    await app.dashboard.runJob(job, says("Good morning, sir."));
    const wrong = await failure(app.dashboard.runJob(job, says("Good morning."), replies("Hello")));
    expect(changes(wrong)).toEqual(['- replies("Hello")', '+ replies("Good morning.")']);
    await expect(app.dashboard.runJob(job, apiFails())).rejects.toThrow(`running ${job} failed`);
  });
});
