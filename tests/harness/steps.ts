export type Matcher = string | RegExp;

export type UserStep = { kind: "user"; text: string };
export type CallsStep = { kind: "calls"; tool: string; input: unknown };
export type GetsStep = { kind: "gets"; match: Matcher };
export type SaysStep = { kind: "says"; text: string };
export type RepliesStep = { kind: "replies"; text: string };
export type RefusesStep = { kind: "refuses" };
export type CutOffStep = { kind: "cutOff" };
export type ApiFailsStep = { kind: "apiFails" };

export type Step =
  | UserStep
  | CallsStep
  | GetsStep
  | SaysStep
  | RepliesStep
  | RefusesStep
  | CutOffStep
  | ApiFailsStep;

export const user = (text: string): UserStep => ({ kind: "user", text });
export const calls = (tool: string, input: unknown): CallsStep => ({ kind: "calls", tool, input });
export const gets = (match: Matcher): GetsStep => ({ kind: "gets", match });
export const says = (text: string): SaysStep => ({ kind: "says", text });
export const replies = (text: string): RepliesStep => ({ kind: "replies", text });
export const refuses = (): RefusesStep => ({ kind: "refuses" });
export const cutOff = (): CutOffStep => ({ kind: "cutOff" });
export const apiFails = (): ApiFailsStep => ({ kind: "apiFails" });

const show = (value: unknown) => JSON.stringify(value);

export const showMatcher = (match: Matcher) =>
  typeof match === "string" ? show(match) : `${match}`;

export const render = (step: Step): string => {
  switch (step.kind) {
    case "user":
    case "says":
    case "replies":
      return `${step.kind}(${show(step.text)})`;
    case "calls":
      return `calls(${show(step.tool)}, ${show(step.input)})`;
    case "gets":
      return `gets(${showMatcher(step.match)})`;
    default:
      return `${step.kind}()`;
  }
};

export const matches = (match: Matcher, actual: string) =>
  typeof match === "string"
    ? match === actual
    : new RegExp(match.source, match.flags.replace("g", "")).test(actual);
