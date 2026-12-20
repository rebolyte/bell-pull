import * as z from "zod";
import { cron, number, textarea } from "../../services/config-schema.ts";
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
    "Variables: {{memories}}, {{topMetrics}}, {{date}}",
  ),
  intakePrompt: textarea(
    z.string().default(DEFAULT_INTAKE_PROMPT),
    "Variables: none (static prompt)",
  ),
  briefingPrompt: textarea(
    z.string().default(DEFAULT_BRIEFING_PROMPT),
    "Variables: {{memories}}, {{weekdays}}, {{today}}, {{messages}}",
  ),
  apology: textarea(z.string().default(DEFAULT_APOLOGY), "Variables: none (static message)"),
  memoryInlineThreshold: number(
    z.number().int().min(0).default(200),
    "Below this many memories, all are included in chat; at or above it, only the ones selected by the settings below",
  ),
  memoryDaysBack: number(
    z.number().int().min(0).default(7),
    "Days of past dated memories to include",
  ),
  memoryDaysAhead: number(
    z.number().int().min(0).default(14),
    "Days of upcoming dated memories to include",
  ),
  memoryRecentUndated: number(
    z.number().int().min(0).default(50),
    "How many recently changed undated memories to include",
  ),
});

export type TelegramConfig = z.infer<typeof configSchema>;

export const resolveConfig = (pc: PluginConfig<TelegramConfig> | null): TelegramConfig =>
  pc?.config ?? configSchema.parse({});

export const resolvePrompts = (pc: PluginConfig<TelegramConfig> | null): TelegramPrompts =>
  resolveConfig(pc);
