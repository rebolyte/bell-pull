import type { AppConfig } from "../../src/services/config.ts";

export const testConfig: AppConfig = {
  PUBLIC_PORT: 0,
  ADMIN_PORT: 0,
  HOST: "localhost",
  APP_ENV: "dev",
  LOG_LEVEL: "error",
  DATABASE_PATH: ":memory:",
  RATE_LIMIT_DELAY_MS: 0,
  TELEGRAM_BOT_TOKEN: "test-bot-token",
  TELEGRAM_CHAT_ID: "123456",
  TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
  SECRETS_KEY: Buffer.alloc(32, 1).toString("base64"),
  ANTHROPIC_API_KEY: "test-api-key",
  ANTHROPIC_MODEL: "claude-haiku-5-5",
  ANTHROPIC_MAX_TOKENS: 1024,
  TIMEZONE: "America/Los_Angeles",
};
