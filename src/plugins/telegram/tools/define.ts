import type Anthropic from "@anthropic-ai/sdk";
import * as R from "remeda";
import * as z from "zod";
import type { PluginConfig } from "../../../domains/plugins/index.ts";
import type { AppError } from "../../../errors.ts";
import type { Deps } from "../../../types/index.ts";

export type ToolContext = Deps<"memory" | "metrics" | "log"> & {
  today: string;
  pluginConfig?: PluginConfig;
};
export type Writes = { changed: number; failed: number };
export type ToolOutput = Writes & { content: string; is_error?: true };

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
  execute,
}: {
  name: string;
  description: string;
  schema: z.ZodType<I>;
  execute: (input: I, context: ToolContext) => Promise<ToolOutput>;
}) => ({
  definition: { name, description, strict: true, input_schema: toInputSchema(schema) },
  async run(input: unknown, context: ToolContext): Promise<ToolOutput> {
    const parsed = schema.safeParse(input);
    if (!parsed.success)
      return failure(`invalid input for ${name}:\n${z.prettifyError(parsed.error)}`, 1);
    return execute(parsed.data, context);
  },
});

export const failure = (content: string, failed: number): ToolOutput => ({
  content,
  is_error: true,
  changed: 0,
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

export const report = (lines: string[], changed: number, failed = 0): ToolOutput => {
  const content = lines.join("\n");
  return failed > 0 && changed === 0 ? failure(content, failed) : { content, changed, failed };
};
