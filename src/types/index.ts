import type { Hono } from "hono";
import type * as z from "zod";
import { ResultAsync } from "neverthrow";
import { OAuth2Tokens } from "arctic";
import type { Bot } from "grammy";
import type { MessagesDomain } from "../domains/messages/index.ts";
import type { MemoryDomain } from "../domains/memory/index.ts";
import type { MetricsDomain } from "../domains/metrics/index.ts";
import type { PluginsDomain } from "../domains/plugins/index.ts";
import type { CronLogDomain } from "../domains/cron-log/index.ts";
import type { Database } from "../services/database.ts";
import type { AppConfig } from "../services/config.ts";
import type { LLMService } from "../services/llm.ts";
import type { Logger } from "../services/logger.ts";
import type { AppError } from "../errors.ts";
import type { RetryFn } from "../utils/retry.ts";

export type TelegramRuntime = {
  makeBot: (deps: { config: AppConfig }) => Bot;
  retry: RetryFn;
};

// the "container"
export type Services = {
  config: AppConfig;
  db: Database;
  log: Logger;
  llm: LLMService;
  telegram: TelegramRuntime;
};

export type Domains = {
  messages: MessagesDomain;
  memory: MemoryDomain;
  metrics: MetricsDomain;
  plugins: PluginsDomain;
  cronLog: CronLogDomain;
};

// oxlint-disable-next-line typescript/no-explicit-any
export type PluginCatalog = readonly Plugin<any, Container>[];

export type Container = Services & Domains & { catalog: PluginCatalog };

export type Deps<K extends keyof Container> = Pick<Container, K>;

export type HonoEnv = {
  Variables: {
    container: Container;
  };
};

export type CronJobRunContext = { name: string; schedule: string };

export type CronJob<D = Container> = {
  name: string;
  schedule: string; // e.g., "0 9 * * *"
  fields?: string[]; // config field keys that belong to this cron job
  run: (deps: D, job: CronJobRunContext) => ResultAsync<Record<string, unknown> | null, AppError>;
};

// Arctic OAuth client interface (subset we use, they don't have generic interface)
export type OAuthClient = {
  createAuthorizationURL: (state: string, codeVerifier: string, scopes: string[]) => URL;
  validateAuthorizationCode: (code: string, codeVerifier: string) => Promise<OAuth2Tokens>;
  refreshAccessToken: (refreshToken: string) => Promise<OAuth2Tokens>;
};

export type OAuthSetup = {
  createClient: (clientId: string, clientSecret: string, redirectUri: string) => OAuthClient;
  scopes: string[];
  createAuthorizationURL?: (
    provider: OAuthClient,
    state: string,
    codeVerifier: string,
    scopes: string[],
  ) => URL;
};

export type ServerApps = {
  public: Hono<HonoEnv>;
  admin: Hono<HonoEnv>;
};

export interface Plugin<TConfig = unknown, D = Container> {
  name: string;
  displayName?: string;
  configSchema?: z.ZodSchema<TConfig>;
  oauth?: OAuthSetup;
  init?: (apps: ServerApps, deps: D) => void;
  cronJobs?: CronJob<D>[] | ((config: TConfig) => CronJob<D>[]);
  onIngest?: (text: string) => Promise<string | null>;
  settingsUI?: (config: TConfig, deps: D) => unknown;
}
