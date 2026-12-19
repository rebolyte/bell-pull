import { isDeepStrictEqual } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_INTAKE_PROMPT } from "../../src/plugins/telegram/prompt.ts";
import {
  makeMessageResponse,
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
  type StreamRequest,
} from "../fixtures/mocks.ts";
import { matches, render, says, user, type Response, type Step, type Turn } from "./script.ts";

type Message = StreamRequest["messages"][number];

type Round = {
  request: StreamRequest;
  content: Anthropic.ContentBlock[];
  ids: string[];
  response: Response;
};

type Active = {
  turn: Turn;
  cached: boolean;
  requests: number;
  first?: StreamRequest;
  last?: Round;
  lines: string[];
  problems: string[];
};

export type Saw = {
  history: Step[];
  memories: string[];
  omitted: number;
  metrics: string[];
  today: string;
  intake: boolean;
};

export const SENDER = "TestUser";
const PREFIX = `${SENDER} says: `;
const PLACEHOLDERS = ["[Conversation continues]", "[Please continue]"];
const EPHEMERAL = { type: "ephemeral" };
const TOOL_ROUNDS = 4;

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((b) => (b?.type === "text" ? b.text : JSON.stringify(b))).join("")
      : JSON.stringify(content);

const shape = (m: unknown): string => {
  const { role, content } = (m ?? {}) as Message;
  return `${role} [${Array.isArray(content) ? content.map((b) => b.type).join(", ") : typeof content}]`;
};

const lines = (system: string, pattern: RegExp) => [...system.matchAll(pattern)].map((m) => m[1]);

const describe = (request: StreamRequest): Saw => {
  const system = request.system ?? "";
  return {
    history: request.messages.slice(0, -1).map((m) => {
      const text = textOf(m.content);
      return m.role === "assistant" ? says(text) : user(text.replace(PREFIX, ""));
    }),
    memories: lines(system, /^- (?:\d{4}-\d{2}-\d{2} )?\[ID: \d+\] - (.*)$/gm),
    omitted: Number(system.match(/Stored but not listed here: (\d+)/)?.[1] ?? 0),
    metrics: lines(system, /^- (\S+ \(\d+ entries\))$/gm),
    today: system.match(/Today's date is (\S+)/)?.[1] ?? "",
    intake: system.includes(DEFAULT_INTAKE_PROMPT),
  };
};

export const makeFakeClaude = () => {
  let turn: Active | null = null;
  let sawRequest: StreamRequest | null = null;
  let toolIds = 0;
  const stray: string[] = [];

  const checkRequest = (t: Active, request: StreamRequest) => {
    const problem = (message: string) => t.problems.push(message);
    if (t.cached && !isDeepStrictEqual(request.cache_control, EPHEMERAL)) {
      problem("request is not cached (cache_control ephemeral missing)");
    }
    const choice = t.requests === TOOL_ROUNDS ? { type: "none" } : undefined;
    if (!isDeepStrictEqual(request.tool_choice, choice)) {
      problem(
        `tool_choice on request ${t.requests + 1} was ${JSON.stringify(request.tool_choice)}, expected ${JSON.stringify(choice)}`,
      );
    }
    if (!t.first) {
      const expected = t.turn.user === undefined ? undefined : `${PREFIX}${t.turn.user}`;
      const last = request.messages.at(-1);
      if (expected && (last?.role !== "user" || last.content !== expected)) {
        problem(
          `last message to Claude was ${JSON.stringify(last)}, expected ${JSON.stringify(expected)}`,
        );
      }
      for (const m of request.messages.slice(0, -1)) {
        const text = textOf(m.content);
        if (typeof m.content !== "string")
          problem(`history message is not plain text: ${shape(m)}`);
        else if (m.role === "user" && !text.startsWith(PREFIX) && !PLACEHOLDERS.includes(text)) {
          problem(`history user message lacks "${PREFIX}": ${JSON.stringify(text)}`);
        }
      }
      return [];
    }
    if (request.system !== t.first.system) problem("system prompt changed between rounds");
    if (!isDeepStrictEqual(request.tools, t.first.tools)) problem("tools changed between rounds");

    const { last } = t;
    const sent = [...last!.request.messages, { role: "assistant", content: last!.content }];
    const drift = sent.findIndex((m, i) => !isDeepStrictEqual(m, request.messages[i]));
    if (drift !== -1) {
      problem(
        `message #${drift + 1} was not replayed exactly (thinking included): expected ${shape(sent[drift])}, got ${shape(request.messages[drift])}`,
      );
    }
    const tail = request.messages.slice(sent.length);
    const content = tail[0]?.content;
    if (tail.length !== 1 || tail[0].role !== "user" || !Array.isArray(content)) {
      problem(
        `after tool calls, expected one user message of tool results, got ${tail.map(shape).join(", ")}`,
      );
      return [];
    }
    const results = (content as Anthropic.ToolResultBlockParam[]).filter(
      (b) => b.type === "tool_result",
    );
    const ids = results.map((b) => b.tool_use_id);
    last!.ids
      .filter((id) => !ids.includes(id))
      .forEach((id) =>
        problem(
          `no tool_result for ${id} (${render(last!.response.calls[last!.ids.indexOf(id)])})`,
        ),
      );
    ids
      .filter((id) => !last!.ids.includes(id))
      .forEach((id) => problem(`tool_result for unknown call ${id}`));
    if (
      ids.every((id) => last!.ids.includes(id)) &&
      ids.length === last!.ids.length &&
      !isDeepStrictEqual(ids, last!.ids)
    ) {
      problem(`tool results out of order: expected ${last!.ids.join(", ")}, got ${ids.join(", ")}`);
    }
    return results.map((b, i) => {
      const text = textOf(b.content);
      const expected = last!.response.gets[i];
      if (expected && matches(expected, text, !!b.is_error)) return render(expected);
      return `${b.is_error ? "getsError" : "gets"}(${JSON.stringify(text)})`;
    });
  };

  const reject = (message: string) => ({ finalMessage: () => Promise.reject(new Error(message)) });

  const stream = (request: StreamRequest) => {
    const t = turn;
    if (!t) {
      stray.push("Claude was called outside a conversation");
      return reject("fake Claude: no conversation running");
    }
    const wanted = !t.first || t.last?.response.stop === "tool_use";
    const results = wanted ? checkRequest(t, request) : [];
    t.first ??= request;
    if (t.requests === 0) sawRequest = request;
    const response = wanted ? t.turn.responses[t.requests] : undefined;
    t.requests += 1;
    if (!response) {
      t.problems.push("Claude was asked again but the script expects no further request");
      t.lines.push("<unexpected extra request to Claude>");
      return reject("fake Claude: script ran out");
    }
    t.lines.push(...results, ...response.shown.map(render));
    if (response.stop === "error") {
      t.last = { request, content: [], ids: [], response };
      return reject("API down");
    }

    const ids = response.calls.map(() => `toolu_${++toolIds}`);
    const content = [
      ...(ids.length ? [makeThinkingBlock(`planning ${toolIds}`, `sig-${toolIds}`)] : []),
      ...(response.say === undefined ? [] : [makeTextBlock(response.say)]),
      ...response.calls.map((c, i) => makeToolUseBlock(c.tool, c.input, ids[i])),
    ];
    t.last = { request, content, ids, response };
    return {
      finalMessage: () =>
        Promise.resolve(
          makeMessageResponse(content, { stop_reason: response.stop as Anthropic.StopReason }),
        ),
    };
  };

  return {
    client: { messages: { stream } } as unknown as Anthropic,
    begin: (next: Turn, cached: boolean) => {
      turn = { turn: next, cached, requests: 0, lines: [], problems: stray.splice(0) };
    },
    end: () => {
      const { lines: shown, problems } = turn!;
      turn = null;
      return { lines: shown, problems };
    },
    get saw(): Saw {
      if (!sawRequest) throw new Error("Claude has not been asked anything yet");
      return describe(sawRequest);
    },
  };
};

export type FakeClaude = ReturnType<typeof makeFakeClaude>;
