import type Anthropic from "@anthropic-ai/sdk";
import { okAsync, type ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import * as R from "remeda";
import * as z from "zod";
import type { ToolCall } from "../services/llm.ts";
import type { Logger } from "../services/logger.ts";
import type { AppError } from "../errors.ts";
import type { PluginConfig } from "./plugins/index.ts";

export type Parsed<A> =
  | { kind: "ok"; call: ToolCall; action: A }
  | { kind: "invalid"; call: ToolCall; error: string }
  | { kind: "unknown"; call: ToolCall };

export type Outcome =
  | { kind: "done"; call: ToolCall; summary: string; changed: number; failed: number }
  | { kind: "failed"; call: ToolCall; error: string; failed: number };

export type ToolContext = { today: string; pluginConfig?: PluginConfig };

export type ToolSchemas = Record<string, z.ZodType>;

export type ToolAction<S extends ToolSchemas> = {
  [K in keyof S & string]: { name: K; input: z.output<S[K]> };
}[keyof S & string];

export type ItemStatus = "changed" | "failed" | "unchanged";
export type ItemResult = { line: string; status: ItemStatus };

const REJECTED_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
] as const;

export const toInputSchema = (schema: z.ZodType): Anthropic.Tool.InputSchema => {
  const json = z.toJSONSchema(schema, {
    io: "input",
    // Zod's override hook can only work by mutating the schema it is handed
    override: ({ jsonSchema }) => {
      for (const key of REJECTED_KEYWORDS) delete jsonSchema[key];
    },
  });
  return R.omit(json, ["$schema"]) as Anthropic.Tool.InputSchema;
};

export const defineTool = (
  name: string,
  description: string,
  schema: z.ZodType,
): Anthropic.Tool => ({
  name,
  description,
  strict: true,
  input_schema: toInputSchema(schema),
});

export const makeParser =
  <S extends ToolSchemas>(schemas: S) =>
  (call: ToolCall): Parsed<ToolAction<S>> => {
    if (!Object.hasOwn(schemas, call.name)) return { kind: "unknown", call };
    const parsed = schemas[call.name]!.safeParse(call.input);
    if (!parsed.success) {
      return { kind: "invalid", call, error: z.prettifyError(parsed.error) };
    }
    return {
      kind: "ok",
      call,
      action: { name: call.name, input: parsed.data } as ToolAction<S>,
    };
  };

export const failedOutcome = (call: ToolCall, error: string, failed: number): Outcome => ({
  kind: "failed",
  call,
  error,
  failed,
});

export const settle = (call: ToolCall, items: ItemResult[]): Outcome => {
  const failed = items.filter((i) => i.status === "failed").length;
  const lines = items.map((i) => i.line).join("\n");
  if (!R.isEmpty(items) && failed === items.length) return failedOutcome(call, lines, failed);
  return {
    kind: "done",
    call,
    summary: lines,
    changed: items.filter((i) => i.status === "changed").length,
    failed,
  };
};

export const recoverDbError =
  (log: Logger, call: ToolCall, itemCount: number, message: string) =>
  (error: AppError): ResultAsync<Outcome, never> => {
    log.error(`Tool ${call.name} failed`, { call, error });
    return okAsync(failedOutcome(call, message, itemCount));
  };

export const runParsed =
  <A>(execute: (call: ToolCall, action: A) => ResultAsync<Outcome, never>) =>
  (parsed: Parsed<A>): ResultAsync<Outcome, never> =>
    match(parsed)
      .with({ kind: "ok" }, ({ call, action }) => execute(call, action))
      .with({ kind: "invalid" }, ({ call, error }) =>
        okAsync(failedOutcome(call, `invalid input for ${call.name}:\n${error}`, 1)),
      )
      .with({ kind: "unknown" }, ({ call }) =>
        okAsync(failedOutcome(call, `unknown tool: ${call.name}`, 1)),
      )
      .exhaustive();

export const toToolResult = (outcome: Outcome): Anthropic.ToolResultBlockParam =>
  match(outcome)
    .with({ kind: "done" }, (o) => ({
      type: "tool_result" as const,
      tool_use_id: o.call.id,
      content: o.summary,
    }))
    .with({ kind: "failed" }, (o) => ({
      type: "tool_result" as const,
      tool_use_id: o.call.id,
      content: o.error,
      is_error: true,
    }))
    .exhaustive();
