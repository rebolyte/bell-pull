import type { Handler } from "hono";
import * as z from "zod";
import { generateCodeVerifier, generateState, OAuth2RequestError } from "arctic";
import { DateTime } from "luxon";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import * as R from "remeda";
import type { Deps, HonoEnv, OAuthSetup, ServerApps } from "../types/index.ts";
import { type AppError, appError } from "../errors.ts";

const oauthClientConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});

const dateToISO = (date: Date | null | undefined): string | null =>
  date ? DateTime.fromJSDate(date).toISO() : null;

const getBaseUrl = (req: Request): string => {
  const url = new URL(req.url);
  return `${url.protocol}//${url.host}`;
};

export type OAuthDeps = Deps<"config" | "log" | "plugins">;

type PendingAuth = {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  expiresAt: number;
};

const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;

const pendingAuths = new Map<string, PendingAuth>();

export const registerOAuthRoutes = (
  apps: ServerApps,
  pluginName: string,
  oauth: OAuthSetup,
  container: OAuthDeps,
): void => {
  const { createClient, scopes, createAuthorizationURL } = oauth;
  const basePath = `/oauth/${pluginName}`;

  const authorize: Handler<HonoEnv> = async (c) => {
    const config = await container.plugins.requireConfig(pluginName, oauthClientConfigSchema);

    if (config.isErr()) {
      return c.text(config.error.message, config.error.type === "db" ? 500 : 400);
    }

    const { clientId, clientSecret } = config.value.config;

    const redirectUri = `${
      container.config.PUBLIC_URL ?? getBaseUrl(c.req.raw)
    }${basePath}/callback`;
    const oauthClient = createClient(clientId, clientSecret, redirectUri);

    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    pendingAuths.set(pluginName, {
      state,
      codeVerifier,
      redirectUri,
      expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
    });

    const url = createAuthorizationURL
      ? createAuthorizationURL(oauthClient, state, codeVerifier, scopes)
      : oauthClient.createAuthorizationURL(state, codeVerifier, scopes);
    return c.redirect(url.toString());
  };

  const callback: Handler<HonoEnv> = async (c) => {
    const code = c.req.query("code");
    const stateParam = c.req.query("state");

    if (!code || !stateParam) {
      return c.text("Missing OAuth parameters", 400);
    }

    const pending = pendingAuths.get(pluginName);
    if (!pending || pending.state !== stateParam || pending.expiresAt < Date.now()) {
      return c.text("Invalid or expired state", 400);
    }

    const { codeVerifier, redirectUri } = pending;
    pendingAuths.delete(pluginName);

    const configResult = await container.plugins.requireConfig(pluginName, oauthClientConfigSchema);

    if (configResult.isErr()) {
      return c.text(configResult.error.message, configResult.error.type === "db" ? 500 : 400);
    }

    const existingConfig = configResult.value.config;
    const { clientId, clientSecret } = existingConfig;
    const oauthClient = createClient(clientId, clientSecret, redirectUri);

    try {
      const tokens = await oauthClient.validateAuthorizationCode(code, codeVerifier);

      let refreshToken: string | null = null;
      try {
        refreshToken = tokens.refreshToken();
      } catch {
        container.log.warn`No refresh token returned by provider`;
      }

      const updatedConfig = {
        ...existingConfig,
        accessToken: tokens.accessToken(),
        refreshToken,
        tokenExpiresAt: dateToISO(tokens.accessTokenExpiresAt()),
      };

      const saveResult = await container.plugins.setConfig(pluginName, updatedConfig);
      if (saveResult.isErr()) {
        container.log.error`Failed to save OAuth tokens: ${saveResult.error.message}`;
        return c.text("Failed to save tokens", 500);
      }

      container.log.info`OAuth connected for plugin ${pluginName}`;
      const adminBase = container.config.ADMIN_URL ?? "";
      return c.redirect(`${adminBase}/dashboard/plugins/${pluginName}?flash=connected`);
    } catch (e) {
      container.log.error`OAuth token exchange failed: ${e}`;
      return c.text("OAuth authorization failed", 400);
    }
  };

  // User clicks Connect → /oauth/{name}/authorize
  // -> reads clientId/clientSecret from stored config
  // -> redirects to provider
  apps.admin.get(`${basePath}/authorize`, authorize);

  // OAuth client callback → /oauth/{name}/callback
  // -> exchanges code for tokens
  // -> merges tokens into existing config, saves
  apps.public.get(`${basePath}/callback`, callback);
  apps.admin.get(`${basePath}/callback`, callback);
};

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string | null;
  tokenExpiresAt: string | null;
};

const isGrantRejected = (error: AppError): boolean =>
  error.cause instanceof OAuth2RequestError && error.cause.code === "invalid_grant";

const dropRejectedTokens = (
  pluginName: string,
  rejectedToken: string,
  { plugins }: Deps<"plugins">,
): ResultAsync<void, AppError> =>
  plugins
    .requireConfig<Record<string, unknown>>(pluginName)
    .andThen(({ config }) =>
      config.refreshToken === rejectedToken
        ? plugins.setConfig(
            pluginName,
            R.omit(config, ["accessToken", "refreshToken", "tokenExpiresAt"]),
          )
        : okAsync(undefined),
    );

export const refreshPluginToken = (
  pluginName: string,
  oauth: OAuthSetup,
  container: Deps<"plugins">,
): ResultAsync<OAuthTokens, AppError> => {
  const { createClient } = oauth;

  return container.plugins
    .requireConfig(
      pluginName,
      oauthClientConfigSchema.extend({ refreshToken: z.string().nullish() }),
    )
    .andThen((configRow) => {
      const config = configRow.config;
      const currentRefreshToken = config.refreshToken;
      if (!currentRefreshToken) {
        return errAsync(appError("plugin", "[oauth] No refresh token available"));
      }

      const oauthClient = createClient(config.clientId, config.clientSecret, "");

      return ResultAsync.fromPromise(oauthClient.refreshAccessToken(currentRefreshToken), (e) =>
        appError("plugin", `[oauth] Token refresh failed: ${e}`, e),
      )
        .orElse((error) =>
          isGrantRejected(error)
            ? dropRejectedTokens(pluginName, currentRefreshToken, container).andThen(() =>
                errAsync(error),
              )
            : errAsync(error),
        )
        .andThen((tokens) => {
          let refreshToken = config.refreshToken;
          try {
            refreshToken = tokens.refreshToken();
          } catch {
            // TODO
            // No new refresh token, keep existing one
          }

          const newTokens: OAuthTokens = {
            accessToken: tokens.accessToken(),
            refreshToken: refreshToken ?? null,
            tokenExpiresAt: dateToISO(tokens.accessTokenExpiresAt()),
          };

          return container.plugins
            .setConfig(pluginName, { ...config, ...newTokens })
            .map(() => newTokens);
        });
    });
};
