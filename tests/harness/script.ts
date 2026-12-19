export type Matcher = string | RegExp;

type Text = { kind: "user" | "stranger" | "says" | "replies"; text: string };
export type Call = { kind: "calls"; tool: string; input: unknown };
export type Gets = { kind: "gets"; match: Matcher; error: boolean };
type Bare = { kind: "refuses" | "cutOff" | "apiFails" | "ignored" };
export type Step = Text | Call | Gets | Bare;

export const user = (text: string): Step => ({ kind: "user", text });
export const stranger = (text: string): Step => ({ kind: "stranger", text });
export const says = (text: string): Step => ({ kind: "says", text });
export const replies = (text: string): Step => ({ kind: "replies", text });
export const calls = (tool: string, input: unknown): Step => ({ kind: "calls", tool, input });
export const gets = (match: Matcher): Step => ({ kind: "gets", match, error: false });
export const getsError = (match: Matcher): Step => ({ kind: "gets", match, error: true });
export const refuses = (): Step => ({ kind: "refuses" });
export const cutOff = (): Step => ({ kind: "cutOff" });
export const apiFails = (): Step => ({ kind: "apiFails" });
export const ignored = (): Step => ({ kind: "ignored" });

export const render = (step: Step): string => {
  switch (step.kind) {
    case "user":
    case "stranger":
    case "says":
    case "replies":
      return `${step.kind}(${JSON.stringify(step.text)})`;
    case "calls":
      return `calls(${JSON.stringify(step.tool)}, ${JSON.stringify(step.input)})`;
    case "gets": {
      const match = typeof step.match === "string" ? JSON.stringify(step.match) : `${step.match}`;
      return `${step.error ? "getsError" : "gets"}(${match})`;
    }
    default:
      return `${step.kind}()`;
  }
};

export const matches = (step: Gets, text: string, isError: boolean) =>
  step.error === isError &&
  (typeof step.match === "string" ? step.match === text : new RegExp(step.match).test(text));

export type Response = {
  say?: string;
  calls: Call[];
  gets: Gets[];
  stop: "end_turn" | "tool_use" | "refusal" | "max_tokens" | "error";
  shown: Step[];
};

export type Turn = {
  user?: string;
  stranger?: string;
  steps: Step[];
  responses: Response[];
  replies: string[];
  finalSays?: string;
};

const span = (steps: Step[], pred: (s: Step) => boolean): [Step[], Step[]] => {
  const end = steps.findIndex((s) => !pred(s));
  return end === -1 ? [steps, []] : [steps.slice(0, end), steps.slice(end)];
};

const STOPS = { refuses: "refusal", cutOff: "max_tokens" } as const;

const readResponse = (steps: Step[]): [Response, Step[]] | null => {
  const [head] = steps;
  if (head?.kind === "apiFails") {
    return [{ calls: [], gets: [], stop: "error", shown: [head] }, steps.slice(1)];
  }
  const say = head?.kind === "says" ? head : undefined;
  const [callSteps, afterCalls] = span(say ? steps.slice(1) : steps, (s) => s.kind === "calls");
  const end =
    afterCalls[0]?.kind === "refuses" || afterCalls[0]?.kind === "cutOff"
      ? afterCalls[0]
      : undefined;
  if (!say && !callSteps.length && !end) return null;

  const [getSteps, rest] =
    callSteps.length && !end
      ? span(afterCalls, (s) => s.kind === "gets")
      : [[], end ? afterCalls.slice(1) : afterCalls];
  const stop = end
    ? STOPS[end.kind as keyof typeof STOPS]
    : callSteps.length
      ? "tool_use"
      : "end_turn";
  const response: Response = {
    say: say?.text,
    calls: callSteps as Call[],
    gets: getSteps as Gets[],
    stop,
    shown: [...(say ? [say] : []), ...callSteps, ...(end ? [end] : [])],
  };
  return [response, rest];
};

const readResponses = (steps: Step[]): [Response[], Step[]] => {
  const next = readResponse(steps);
  if (!next) return [[], steps];
  const [more, rest] = readResponses(next[1]);
  return [[next[0], ...more], rest];
};

export const parseTurn = (steps: Step[], { job = false } = {}): Turn => {
  const head = steps[0];
  const [responses, rest] = readResponses(
    head?.kind === "user" || head?.kind === "stranger" ? steps.slice(1) : steps,
  );
  const stray = rest.find((s) => s.kind !== "replies" && s.kind !== "ignored");
  if (stray) throw new Error(`Bad conversation script: unexpected ${render(stray)}`);

  const last = responses.at(-1);
  const turn: Turn = {
    user: head?.kind === "user" ? head.text : undefined,
    stranger: head?.kind === "stranger" ? head.text : undefined,
    steps,
    responses,
    replies: rest.flatMap((s) => (s.kind === "replies" ? [s.text] : [])),
    finalSays: last?.stop === "end_turn" ? last.say : undefined,
  };
  const answered = turn.replies.length || turn.finalSays !== undefined || rest.length;
  const mayStaySilent = job && (!responses.length || last?.stop === "error");
  if (!answered && !mayStaySilent) {
    throw new Error(
      `Bad conversation script: a turn must end with says(...), replies(...) or ignored(), got ${last ? render(last.shown.at(-1)!) : "nothing"}`,
    );
  }
  return turn;
};

export const splitTurns = (steps: Step[]): Step[][] =>
  steps.reduce<Step[][]>((turns, step) => {
    if (step.kind === "user" || step.kind === "stranger") return [...turns, [step]];
    if (!turns.length)
      throw new Error(`Bad conversation script: ${render(step)} before any user(...)`);
    return [...turns.slice(0, -1), [...turns.at(-1)!, step]];
  }, []);
