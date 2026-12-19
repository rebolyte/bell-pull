import { diffLines } from "./diff.ts";
import type { FakeClaude } from "./fake-claude.ts";
import type { FakeTelegram, Sent } from "./fake-telegram.ts";
import { parseTurn, splitTurns, type ParsedTurn } from "./script.ts";
import { render, type Step } from "./steps.ts";

export type Trigger = (turn: ParsedTurn) => Promise<string[]>;

type Env = { claude: FakeClaude; telegram: FakeTelegram; chatId: string };

const quote = (s: string) => JSON.stringify(s);

const sameTexts = (a: string[], b: string[]) =>
  a.length === b.length && a.every((t, i) => t === b[i]);

const replyLines = (turn: ParsedTurn, sent: Sent[], chatId: string): string[] => {
  const texts = sent.map((m) => m.text);
  const expected = turn.replies.length
    ? turn.replies
    : turn.finalSays !== undefined
      ? [turn.finalSays]
      : [];
  const wrongChat = sent.filter((m) => m.chatId !== chatId);
  if (!wrongChat.length && sameTexts(texts, expected))
    return turn.replies.map((t) => `replies(${quote(t)})`);
  if (
    !wrongChat.length &&
    !turn.replies.length &&
    turn.finalSays !== undefined &&
    sameTexts(texts, [turn.finalSays])
  )
    return [];
  if (!sent.length) return ["replies(<nothing sent to Telegram>)"];
  return sent.map(
    (m) =>
      `replies(${quote(m.text)})${m.chatId === chatId ? "" : ` [sent to chat ${m.chatId}, expected ${chatId}]`}`,
  );
};

const failure = (
  transcript: string[][],
  expected: string[],
  actual: string[],
  violations: string[],
) =>
  [
    "Conversation did not go as scripted",
    ...(violations.length ? ["", "Problems:", ...violations.map((v) => `  * ${v}`)] : []),
    "",
    "Conversation (- expected, + actual):",
    ...diffLines([...transcript.flat(), ...expected], [...transcript.flat(), ...actual]),
  ].join("\n");

export const runConversation = async (
  { claude, telegram, chatId }: Env,
  steps: Step[],
  trigger: Trigger,
  { cached, withUser }: { cached: boolean; withUser: boolean },
): Promise<void> => {
  const scripts = withUser ? splitTurns(steps) : [steps];
  const passed: string[][] = [];

  for (const script of scripts) {
    const turn = parseTurn(script);
    telegram.drain();
    claude.begin(turn, { cached });
    const triggerProblems = await trigger(turn);
    const report = claude.end();
    const { sent, violations: telegramProblems } = telegram.drain();

    const actual = [
      ...(turn.user !== undefined ? [render({ kind: "user", text: turn.user })] : []),
      ...report.lines,
      ...replyLines(turn, sent, chatId),
    ];
    const expected = turn.steps.map(render);
    const violations = [...triggerProblems, ...report.violations, ...telegramProblems];
    const same = sameTexts(expected, actual);

    if (!same || violations.length) {
      throw new Error(failure(passed, expected, actual, violations));
    }
    passed.push(expected);
  }
};
