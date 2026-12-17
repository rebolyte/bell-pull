import * as z from "zod";
import { cron, textarea } from "../../services/config-schema.ts";
import type { PluginConfig } from "../../domains/plugins/index.ts";
import {
  DEFAULT_APOLOGY,
  DEFAULT_BACKSTORY,
  DEFAULT_BRIEFING_PROMPT,
  DEFAULT_INTAKE_PROMPT,
  DEFAULT_SYSTEM_PROMPT,
  type TelegramPrompts,
} from "./prompt.ts";

export const configSchema = z.object({
  "telegram-send-daily-briefing-schedule": cron(z.string().default("0 9 * * *")),
  backstory: textarea(
    z.string().default(DEFAULT_BACKSTORY),
    "Variables: none (static character definition)",
  ),
  systemPrompt: textarea(
    z.string().default(DEFAULT_SYSTEM_PROMPT),
    "Variables: {{memories}}, {{date}}",
  ),
  intakePrompt: textarea(
    z.string().default(DEFAULT_INTAKE_PROMPT),
    "Variables: none (static prompt)",
  ),
  briefingPrompt: textarea(
    z.string().default(DEFAULT_BRIEFING_PROMPT),
    "Variables: {{memories}}, {{weekdays}}, {{today}}",
  ),
  apology: textarea(z.string().default(DEFAULT_APOLOGY), "Variables: none (static message)"),
  memoryInlineThreshold: z.number().int().min(0).default(200),
  memoryDaysBack: z.number().int().min(0).default(7),
  memoryDaysAhead: z.number().int().min(0).default(14),
  memoryRecentUndated: z.number().int().min(0).default(50),
});

export type TelegramConfig = z.infer<typeof configSchema>;

export const resolvePrompts = (pc: PluginConfig<TelegramConfig> | null): TelegramPrompts =>
  pc?.config ?? configSchema.parse({});
