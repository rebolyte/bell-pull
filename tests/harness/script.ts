import { render, type CallsStep, type GetsStep, type Step } from "./steps.ts";

export type Stop = "end_turn" | "tool_use" | "refusal" | "max_tokens";

export type ScriptedMessage = {
  kind: "message";
  say?: string;
  calls: CallsStep[];
  stop: Stop;
  gets: GetsStep[];
  shown: Step[];
};

export type ScriptedResponse = ScriptedMessage | { kind: "error"; shown: Step[] };

export type ParsedTurn = {
  user?: string;
  steps: Step[];
  responses: ScriptedResponse[];
  replies: string[];
  finalSays?: string;
};

const span = (steps: Step[], kind: Step["kind"]): [Step[], Step[]] => {
  const end = steps.findIndex((s) => s.kind !== kind);
  return end === -1 ? [steps, []] : [steps.slice(0, end), steps.slice(end)];
};

const readResponse = (steps: Step[]): [ScriptedResponse, Step[]] | null => {
  const first = steps[0];
  if (first?.kind === "apiFails") return [{ kind: "error", shown: [first] }, steps.slice(1)];

  const say = first?.kind === "says" ? first : undefined;
  const [callSteps, afterCalls] = span(say ? steps.slice(1) : steps, "calls");
  const ending =
    afterCalls[0]?.kind === "refuses" || afterCalls[0]?.kind === "cutOff"
      ? afterCalls[0]
      : undefined;
  if (!say && !callSteps.length && !ending) return null;

  const afterEnding = ending ? afterCalls.slice(1) : afterCalls;
  const [getSteps, rest] =
    callSteps.length && !ending ? span(afterEnding, "gets") : [[], afterEnding];
  const stop: Stop = ending
    ? ending.kind === "refuses"
      ? "refusal"
      : "max_tokens"
    : callSteps.length
      ? "tool_use"
      : "end_turn";
  return [
    {
      kind: "message",
      say: say?.text,
      calls: callSteps as CallsStep[],
      stop,
      gets: getSteps as GetsStep[],
      shown: [...(say ? [say] : []), ...callSteps, ...(ending ? [ending] : [])],
    },
    rest,
  ];
};

const readResponses = (steps: Step[]): [ScriptedResponse[], Step[]] => {
  const next = readResponse(steps);
  if (!next) return [[], steps];
  const [more, rest] = readResponses(next[1]);
  return [[next[0], ...more], rest];
};

export const parseTurn = (steps: Step[]): ParsedTurn => {
  const head = steps[0];
  const body = head?.kind === "user" ? steps.slice(1) : steps;
  const [responses, rest] = readResponses(body);
  const stray = rest.find((s) => s.kind !== "replies");
  if (stray) {
    throw new Error(
      `Bad conversation script: unexpected ${render(stray)} (gets must follow calls, says or calls end a response)`,
    );
  }
  const replies = rest.flatMap((s) => (s.kind === "replies" ? [s.text] : []));
  const last = responses.at(-1);
  return {
    user: head?.kind === "user" ? head.text : undefined,
    steps,
    responses,
    replies,
    finalSays: last?.kind === "message" && last.stop === "end_turn" ? last.say : undefined,
  };
};

export const splitTurns = (steps: Step[]): Step[][] =>
  steps.reduce<Step[][]>((turns, step) => {
    if (step.kind === "user") return [...turns, [step]];
    if (!turns.length)
      throw new Error(`Bad conversation script: ${render(step)} before any user(...)`);
    return [...turns.slice(0, -1), [...turns.at(-1)!, step]];
  }, []);
