import { expect } from "bun:test";
import type { FakeClaude } from "./fake-claude.ts";
import type { FakeTelegram } from "./fake-telegram.ts";
import { parseTurn, render, splitTurns, type Step, type Turn } from "./script.ts";

export type Env = { claude: FakeClaude; telegram: FakeTelegram; chatId: string };

const replyLines = (script: Step[], turn: Turn, texts: string[]): string[] => {
  const silent = turn.finalSays === undefined && !turn.replies.length;
  if (!texts.length) {
    return script.some((s) => s.kind === "ignored")
      ? ["ignored()"]
      : silent
        ? []
        : ["<nothing sent to Telegram>"];
  }
  const implied = texts.length === 1 && texts[0] === turn.finalSays && !turn.replies.length;
  return implied ? [] : texts.map((t) => `replies(${JSON.stringify(t)})`);
};

export const runConversation = async (
  { claude, telegram, chatId }: Env,
  steps: Step[],
  trigger: (turn: Turn) => Promise<string[]>,
  { chat }: { chat: boolean },
): Promise<void> => {
  const passed: string[] = [];
  for (const script of chat ? splitTurns(steps) : [steps]) {
    const turn = parseTurn(script, { job: !chat });
    telegram.drain();
    claude.begin(turn, chat);
    const triggerProblems = await trigger(turn);
    const report = claude.end();
    const { sent, problems: apiProblems } = telegram.drain();

    const actual = [
      ...(turn.user === undefined ? [] : [render(script[0])]),
      ...report.lines,
      ...replyLines(
        script,
        turn,
        sent.map((m) => m.text),
      ),
    ];
    const wrongChat = sent
      .filter((m) => m.chatId !== chatId)
      .map((m) => `sent to chat ${m.chatId}, expected ${chatId}`);
    const problems = [...triggerProblems, ...report.problems, ...apiProblems, ...wrongChat];

    expect({ problems, conversation: [...passed, ...actual] }).toEqual({
      problems: [],
      conversation: [...passed, ...script.map(render)],
    });
    passed.push(...script.map(render));
  }
};
