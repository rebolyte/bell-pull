import { z } from "zod";
import type { LogLevel } from "./logger.ts";
import { parseKeyBytes } from "./secrets.ts";

const logLevels: readonly LogLevel[] = ["trace", "debug", "info", "warning", "error", "fatal"];

const ConfigSchema = z.object({
  PUBLIC_PORT: z.coerce.number().default(8000),
  ADMIN_PORT: z.coerce.number().default(8001),
  HOST: z.string().default("0.0.0.0"),
  ADMIN_HOST: z.string().optional(),
  APP_ENV: z.enum(["dev", "prod"]).default("dev"),
  LOG_LEVEL: z.enum(logLevels).default("info"),
  DATABASE_PATH: z.string().default("bell-pull.db"),
  RATE_LIMIT_DELAY_MS: z.coerce.number().default(500),
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN required"),
  TELEGRAM_CHAT_ID: z.string().min(1, "TELEGRAM_CHAT_ID required"),
  TELEGRAM_WEBHOOK_SECRET: z.string().min(1, "TELEGRAM_WEBHOOK_SECRET required"),
  SECRETS_KEY: z
    .string()
    .refine((v) => parseKeyBytes(v).isOk(), "SECRETS_KEY must be base64 of 32 bytes"),
  ANTHROPIC_API_KEY: z.string().min(1, "ANTHROPIC_API_KEY required"),
  ANTHROPIC_MODEL: z.string().default("claude-haiku-5-5"),
  ANTHROPIC_MAX_TOKENS: z.coerce.number().default(16000),
  TIMEZONE: z.string().default("America/Los_Angeles"),
  ADMIN_BASIC_AUTH: z
    .string()
    .regex(/^[^:]+:.+$/, "ADMIN_BASIC_AUTH must be user:pass")
    .optional(),
  PUBLIC_URL: z.url().optional(),
  ADMIN_URL: z.url().optional(),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export const createConfig = (overrides: Partial<AppConfig> = {}): AppConfig => {
  const raw = {
    PUBLIC_PORT: process.env.PUBLIC_PORT,
    ADMIN_PORT: process.env.ADMIN_PORT,
    HOST: process.env.HOST,
    ADMIN_HOST: process.env.ADMIN_HOST,
    APP_ENV: process.env.APP_ENV,
    LOG_LEVEL: process.env.LOG_LEVEL,
    DATABASE_PATH: process.env.DATABASE_PATH,
    RATE_LIMIT_DELAY_MS: process.env.RATE_LIMIT_DELAY_MS,
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
    TELEGRAM_WEBHOOK_SECRET: process.env.TELEGRAM_WEBHOOK_SECRET,
    SECRETS_KEY: process.env.SECRETS_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
    ANTHROPIC_MAX_TOKENS: process.env.ANTHROPIC_MAX_TOKENS,
    TIMEZONE: process.env.TIMEZONE,
    ADMIN_BASIC_AUTH: process.env.ADMIN_BASIC_AUTH,
    PUBLIC_URL: process.env.PUBLIC_URL,
    ADMIN_URL: process.env.ADMIN_URL,
    ...overrides,
  };

  return ConfigSchema.parse(raw);
};
