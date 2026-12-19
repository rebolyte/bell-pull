import { describe, expect, it } from "bun:test";
import { SENDER, startApp, STRANGER_CHAT } from "../../../tests/harness/index.ts";
import { DEFAULT_APOLOGY } from "./prompt.ts";

const apology = (reason: string) => `${DEFAULT_APOLOGY} ${reason}`;

describe("Telegram chat", () => {
  it("replies, stores the exchange and shows Claude the chat so far", async () => {
    await using app = await startApp({ claude: ["Good day, sir.", "Very well, Jim."] });

    await app.send("Hello");
    await app.send("Call me Jim");

    expect(app.telegram.sent).toEqual(["Good day, sir.", "Very well, Jim."]);
    expect(app.requests[1].messages).toEqual([
      { role: "user", content: `${SENDER} says: Hello` },
      { role: "assistant", content: "Good day, sir." },
      { role: "user", content: `${SENDER} says: Call me Jim` },
    ]);
    expect(await app.chat()).toEqual([
      "user: Hello",
      "bot: Good day, sir.",
      "user: Call me Jim",
      "bot: Very well, Jim.",
    ]);
  });

  it("sends an apology when the LLM or the database fails", async () => {
    await using llm = await startApp({ claude: [new Error("API down")] });
    await llm.send("Hello");
    expect(llm.telegram.sent).toEqual([
      apology("I am experiencing some difficulty processing your request."),
    ]);

    await using db = await startApp();
    await db.db.destroy();
    await db.send("Hello");
    expect(db.telegram.sent).toEqual([
      apology("I am having trouble accessing my records at the moment."),
    ]);
  });

  it("ignores messages from other chats: nothing is sent, asked or stored", async () => {
    await using app = await startApp();

    await app.send("Hello", STRANGER_CHAT);

    expect(app.telegram.sent).toEqual([]);
    expect(app.requests).toEqual([]);
    expect(await app.chat()).toEqual([]);
  });

  it("answers empty text with an apology and ignores slash commands, without calling the LLM", async () => {
    await using app = await startApp();
    const misunderstood = apology("I seem to have misunderstood something in your message.");

    await app.send("/nope");
    expect(app.telegram.sent).toEqual([]);

    await app.send("");
    expect(app.telegram.sent).toEqual([misunderstood]);
    expect(app.requests).toEqual([]);
    expect(await app.chat()).toEqual([`bot: ${misunderstood}`]);
  });
});
