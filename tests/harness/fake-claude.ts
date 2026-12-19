import { isDeepStrictEqual } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import {
  makeMessageResponse,
  makeTextBlock,
  makeThinkingBlock,
  makeToolUseBlock,
  type StreamRequest,
} from "../fixtures/mocks.ts";
import type { ParsedTurn, ScriptedMessage } from "./script.ts";
import { matches, render, says, user, type Step } from "./steps.ts";

type Block = Anthropic.Messages.ContentBlock;

type Previous = {
  request: StreamRequest;
  content: Block[];
  callIds: string[];
  scripted: ScriptedMessage;
};

type ActiveTurn = {
  script: ParsedTurn;
  cached: boolean;
  requests: number;
  next: number;
  first?: StreamRequest;
  previous?: Previous;
  lines: string[];
  violations: string[];
};

export type TurnReport = { lines: string[]; violations: string[] };

export type Saw = { history: Step[]; memories: string[]; omitted: number };

export const SENDER = "TestUser";
const PLACEHOLDERS = ["[Conversation continues]", "[Please continue]"];

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((b) => (b?.type === "text" ? b.text : JSON.stringify(b))).join("")
      : JSON.stringify(content);

const quote = (s: string) => JSON.stringify(s);

const shape = (message: unknown): string => {
  const { role, content } = (message ?? {}) as { role?: string; content?: unknown };
  const kinds = Array.isArray(content) ? content.map((b) => b?.type).join(", ") : typeof content;
  return `${role} [${kinds}]`;
};

const systemOf = (request: StreamRequest) => request.system ?? "";

const parseHistory = (request: StreamRequest): Step[] =>
  request.messages.slice(0, -1).map((m) => {
    const text = textOf(m.content);
    if (m.role === "assistant") return says(text);
    const prefix = `${SENDER} says: `;
    return user(text.startsWith(prefix) ? text.slice(prefix.length) : text);
  });

const parseMemories = (system: string): string[] =>
  [...system.matchAll(/^- (?:\d{4}-\d{2}-\d{2} )?\[ID: \d+\] - (.*)$/gm)].map((m) => m[1]);

const parseOmitted = (system: string): number =>
  Number(system.match(/Stored but not listed here: (\d+)/)?.[1] ?? 0);

export const makeFakeClaude = () => {
  let turn: ActiveTurn | null = null;
  let sawRequest: StreamRequest | null = null;
  let toolIds = 0;
  const stray: string[] = [];

  const violate = (t: ActiveTurn | null, message: string) =>
    t ? t.violations.push(message) : stray.push(message);

  const checkFirst = (t: ActiveTurn, request: StreamRequest) => {
    const { user: text } = t.script;
    if (text !== undefined) {
      const last = request.messages.at(-1);
      const expected = `${SENDER} says: ${text}`;
      if (last?.role !== "user" || last.content !== expected) {
        t.violations.push(
          `last message to Claude was ${JSON.stringify(last)}, expected user message ${quote(expected)}`,
        );
      }
    }
    for (const m of request.messages.slice(0, -1)) {
      const content = textOf(m.content);
      const attributed = content.startsWith(`${SENDER} says: `) || PLACEHOLDERS.includes(content);
      if (typeof m.content !== "string")
        t.violations.push(`history message is not plain text: ${JSON.stringify(m)}`);
      else if (m.role === "user" && !attributed)
        t.violations.push(`history user message lacks "${SENDER} says: ": ${quote(content)}`);
    }
    if (t.cached && !isDeepStrictEqual(request.cache_control, { type: "ephemeral" })) {
      t.violations.push("request is not cached (cache_control ephemeral missing)");
    }
  };

  const checkLater = (t: ActiveTurn, request: StreamRequest, previous: Previous): string[] => {
    const first = t.first!;
    if (!isDeepStrictEqual(systemOf(request), systemOf(first)))
      t.violations.push("system prompt changed between rounds");
    if (!isDeepStrictEqual(request.tools, first.tools))
      t.violations.push("tools changed between rounds");
    if (t.cached && !isDeepStrictEqual(request.cache_control, { type: "ephemeral" })) {
      t.violations.push("request is not cached (cache_control ephemeral missing)");
    }

    const replayed = [
      ...previous.request.messages,
      { role: "assistant", content: previous.content },
    ];
    const earlier = request.messages.slice(0, replayed.length);
    const drift = replayed.findIndex((m, i) => !isDeepStrictEqual(m, earlier[i]));
    if (drift !== -1) {
      t.violations.push(
        `message #${drift + 1} was not replayed exactly (assistant blocks, thinking included, must come back unchanged): expected ${shape(replayed[drift])}, got ${shape(earlier[drift])}`,
      );
    }

    const tail = request.messages.slice(replayed.length);
    const results = tail.at(-1);
    if (tail.length !== 1 || results?.role !== "user" || !Array.isArray(results.content)) {
      t.violations.push(
        `after tool calls, expected one user message of tool results, got ${JSON.stringify(tail)}`,
      );
      return [];
    }
    const blocks = results.content.filter((b) => b.type === "tool_result");
    if (blocks.length !== results.content.length)
      t.violations.push("tool result message holds blocks that are not tool_result");
    const ids = blocks.map((b) => b.tool_use_id);
    const missing = previous.callIds.filter((id) => !ids.includes(id));
    for (const id of missing)
      t.violations.push(
        `no tool_result for ${id} (${render(previous.scripted.calls[previous.callIds.indexOf(id)])})`,
      );
    const extra = ids.filter((id) => !previous.callIds.includes(id));
    for (const id of extra) t.violations.push(`tool_result for unknown call ${id}`);
    if (!missing.length && !extra.length && !isDeepStrictEqual(ids, previous.callIds)) {
      t.violations.push(
        `tool results out of order: expected ${previous.callIds.join(", ")} but got ${ids.join(", ")}`,
      );
    }

    return blocks.map((b, i) => {
      const content = textOf(b.content);
      const expected = previous.scripted.gets[i];
      if (expected && !b.is_error && matches(expected.match, content)) return render(expected);
      return `gets(${quote(content)})${b.is_error ? " [is_error]" : ""}`;
    });
  };

  const respond = (t: ActiveTurn, scripted: ScriptedMessage, request: StreamRequest) => {
    const callIds = scripted.calls.map(() => `toolu_${++toolIds}`);
    const content: Block[] = [
      ...(scripted.calls.length
        ? [makeThinkingBlock(`planning ${toolIds}`, `sig-${toolIds}`)]
        : []),
      ...(scripted.say !== undefined ? [makeTextBlock(scripted.say)] : []),
      ...scripted.calls.map((c, i) => makeToolUseBlock(c.tool, c.input, callIds[i])),
    ];
    t.previous = { request, content, callIds, scripted };
    t.lines.push(...scripted.shown.map(render));
    return makeMessageResponse(content, { stop_reason: scripted.stop });
  };

  const stream = (request: StreamRequest) => {
    const t = turn;
    const fail = (message: string) => ({ finalMessage: () => Promise.reject(new Error(message)) });
    if (!t) {
      violate(null, "Claude was called outside a conversation");
      return fail("fake Claude: no conversation running");
    }

    const previous = t.previous;
    const gets: string[] = [];
    if (t.requests === 0) {
      t.first = request;
      sawRequest = request;
      checkFirst(t, request);
    } else if (previous?.scripted.stop === "tool_use") {
      gets.push(...checkLater(t, request, previous));
    }
    t.requests += 1;

    if (t.requests > 1 && previous?.scripted.stop !== "tool_use") {
      t.violations.push("Claude was asked again after its last response did not call tools");
      t.lines.push("<unexpected extra request to Claude>");
      return fail("fake Claude: unexpected request");
    }
    t.lines.push(...gets);

    const scripted = t.script.responses[t.next];
    if (!scripted) {
      t.violations.push("Claude was asked again but the script has no more responses");
      t.lines.push("<unexpected extra request to Claude>");
      return fail("fake Claude: script ran out");
    }
    t.next += 1;
    if (scripted.kind === "error") {
      t.lines.push(...scripted.shown.map(render));
      t.previous = undefined;
      return fail("API down");
    }
    const response = respond(t, scripted, request);
    return { finalMessage: () => Promise.resolve(response) };
  };

  return {
    client: { messages: { stream } } as unknown as Anthropic,
    begin: (script: ParsedTurn, { cached }: { cached: boolean }) => {
      turn = { script, cached, requests: 0, next: 0, lines: [], violations: stray.splice(0) };
    },
    end: (): TurnReport => {
      const t = turn!;
      turn = null;
      return { lines: t.lines, violations: t.violations };
    },
    get saw(): Saw {
      if (!sawRequest) throw new Error("Claude has not been asked anything yet");
      return {
        history: parseHistory(sawRequest),
        memories: parseMemories(systemOf(sawRequest)),
        omitted: parseOmitted(systemOf(sawRequest)),
      };
    },
  };
};

export type FakeClaude = ReturnType<typeof makeFakeClaude>;
