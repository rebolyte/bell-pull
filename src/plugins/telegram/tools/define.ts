import type Anthropic from "@anthropic-ai/sdk";
import { ResultAsync } from "neverthrow";
import * as R from "remeda";
import * as z from "zod";
import type { PluginConfig } from "../../../domains/plugins/index.ts";
import type { AppError } from "../../../errors.ts";
import type { Deps } from "../../../types/index.ts";

export type ToolContext = Deps<"memory" | "metrics" | "log" | "plugins" | "cronLog" | "catalog"> & {
  today: string;
  timezone: string;
  pluginConfig?: PluginConfig;
};
export type Changes = { saved: number; failed: number };
export type ToolOutput = Changes & { content: string; is_error?: true };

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

const toInputSchema = (schema: z.ZodType): Anthropic.Tool.InputSchema => {
  const json = z.toJSONSchema(schema, {
    io: "input",
    // Zod's override hook can only work by mutating the schema it is handed
    override: ({ jsonSchema }) => {
      for (const key of REJECTED_KEYWORDS) delete jsonSchema[key];
    },
  });
  return R.omit(json, ["$schema"]) as Anthropic.Tool.InputSchema;
};

export const defineTool = <I>({
  name,
  description,
  schema,
  readOnly = false,
  execute,
}: {
  name: string;
  description: string;
  schema: z.ZodType<I>;
  readOnly?: boolean;
  execute: (input: I, context: ToolContext) => Promise<ToolOutput>;
}) => ({
  definition: { name, description, strict: true, input_schema: toInputSchema(schema) },
  async run(input: unknown, context: ToolContext): Promise<ToolOutput> {
    const parsed = schema.safeParse(input);
    if (!parsed.success)
      return failure(`invalid input for ${name}:\n${z.prettifyError(parsed.error)}`);
    return ResultAsync.fromThrowable(execute, (error) => error)(parsed.data, context).match(
      (output) => output,
      (error) => {
        context.log.error("Chat tool threw", { tool: name, error });
        return failure("unexpected error, the outcome is unknown", readOnly ? 0 : 1);
      },
    );
  },
});

export const failure = (content: string, failed = 0): ToolOutput => ({
  content,
  is_error: true,
  saved: 0,
  failed,
});

export const databaseFailure = (
  log: ToolContext["log"],
  error: AppError,
  message: string,
  failed: number,
) => {
  log.error("Chat tool failed", { error });
  return failure(`database error, ${message}`, failed);
};

export const report = (lines: string[], saved: number, failed = 0): ToolOutput => {
  const content = lines.join("\n");
  return failed > 0 && saved === 0 ? failure(content, failed) : { content, saved, failed };
};
