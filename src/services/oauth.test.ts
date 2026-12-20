import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { Hono } from "hono";
import { OAuth2RequestError, OAuth2Tokens } from "arctic";
import { createTestHarness, type TestHarness } from "../../tests/fixtures/container.ts";
import type { HonoEnv, OAuthSetup, ServerApps } from "../types/index.ts";
import { configSchema as googleCalendarSchema } from "../plugins/google-calendar/schema.ts";
import { configSchema as ticktickSchema } from "../plugins/ticktick/schema.ts";
import { refreshPluginToken, registerOAuthRoutes } from "./oauth.ts";

const NAME = "fake";

const fakeTokens = {
  accessToken: () => "access-1",
  refreshToken: () => "refresh-1",
  accessTokenExpiresAt: () => new Date("2027-01-01T00:00:00Z"),
} as unknown as OAuth2Tokens;

const fakeOAuth: OAuthSetup = {
  scopes: ["read"],
  createClient: () => ({
    createAuthorizationURL: (state) => new URL(`https://provider.test/auth?state=${state}`),
    validateAuthorizationCode: async () => fakeTokens,
    refreshAccessToken: async () => fakeTokens,
  }),
};

describe("OAuth routes", () => {
  let h: TestHarness;
  let apps: ServerApps;

  const authorize = async () => {
    const res = await apps.admin.request(`/oauth/${NAME}/authorize`);
    return new URL(res.headers.get("location")!).searchParams.get("state")!;
  };

  const callback = (state: string) =>
    apps.public.request(`/oauth/${NAME}/callback?code=abc&state=${state}`);

  const storedToken = async () => {
    const result = await h.container.plugins.getConfig<{ accessToken?: string }>(NAME);
    return result._unsafeUnwrap()?.config.accessToken;
  };

  beforeEach(async () => {
    h = await createTestHarness({ config: { PUBLIC_URL: "https://public.test" } });
    apps = { public: new Hono<HonoEnv>(), admin: new Hono<HonoEnv>() };
    registerOAuthRoutes(apps, NAME, fakeOAuth, h.container);
    await h.container.plugins.setConfig(NAME, { clientId: "id", clientSecret: "secret" });
  });

  afterEach(async () => {
    setSystemTime();
    await h.cleanup();
  });

  it("does not expose authorize publicly", async () => {
    const res = await apps.public.request(`/oauth/${NAME}/authorize`);
    expect(res.status).toBe(404);
  });

  it("saves tokens for a state issued by authorize", async () => {
    const state = await authorize();
    const res = await callback(state);

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/dashboard/plugins/${NAME}?flash=connected`);
    expect(await storedToken()).toBe("access-1");
  });

  it.each([
    ["ticktick", ticktickSchema],
    ["google-calendar", googleCalendarSchema],
  ] as const)(
    "saves config %s can read when no refresh token is returned",
    async (name, schema) => {
      const oauth: OAuthSetup = {
        ...fakeOAuth,
        createClient: () => ({
          ...fakeOAuth.createClient("", "", ""),
          validateAuthorizationCode: async () =>
            new OAuth2Tokens({ access_token: "access-1", expires_in: 3600 }),
        }),
      };
      registerOAuthRoutes(apps, name, oauth, h.container);
      await h.container.plugins.setConfig(name, { clientId: "id", clientSecret: "secret" });
      const authorized = await apps.admin.request(`/oauth/${name}/authorize`);
      const state = new URL(authorized.headers.get("location")!).searchParams.get("state")!;
      const res = await apps.public.request(`/oauth/${name}/callback?code=abc&state=${state}`);
      expect(res.status).toBe(302);

      const result = await h.container.plugins.requireConfig<{ accessToken?: string }>(
        name,
        schema,
      );

      expect(result._unsafeUnwrap().config.accessToken).toBe("access-1");
    },
  );

  it("rejects a state authorize did not issue", async () => {
    await authorize();
    const res = await callback("forged");

    expect(res.status).toBe(400);
    expect(await storedToken()).toBeUndefined();
  });

  it("rejects a state that was already used", async () => {
    const state = await authorize();
    await callback(state);
    const res = await callback(state);

    expect(res.status).toBe(400);
  });

  it("rejects an expired state", async () => {
    const state = await authorize();
    setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
    const res = await callback(state);

    expect(res.status).toBe(400);
    expect(await storedToken()).toBeUndefined();
  });
});

describe("refreshPluginToken", () => {
  const settings = { clientId: "id", clientSecret: "secret", calendarId: "primary" };
  const stored = {
    ...settings,
    accessToken: "access-old",
    refreshToken: "refresh-old",
    tokenExpiresAt: "2026-01-01T00:00:00Z",
  };

  const failingOAuth = (error: Error, beforeFail = async () => {}): OAuthSetup => ({
    ...fakeOAuth,
    createClient: () => ({
      ...fakeOAuth.createClient("", "", ""),
      refreshAccessToken: async () => {
        await beforeFail();
        throw error;
      },
    }),
  });

  const invalidGrant = () => new OAuth2RequestError("invalid_grant", null, null, null);

  const configAfterRefresh = async (h: TestHarness, oauth: OAuthSetup) => {
    (await h.container.plugins.setConfig(NAME, stored))._unsafeUnwrap();
    const result = await refreshPluginToken(NAME, oauth, h.container);
    expect(result._unsafeUnwrapErr().message).toContain("Token refresh failed");
    return (await h.container.plugins.getConfig(NAME))._unsafeUnwrap()?.config;
  };

  it("reports a missing refresh token when the stored one is null", async () => {
    await using h = await createTestHarness();
    (await h.container.plugins.setConfig(NAME, { ...stored, refreshToken: null }))._unsafeUnwrap();

    const result = await refreshPluginToken(NAME, fakeOAuth, h.container);

    expect(result._unsafeUnwrapErr().message).toContain("No refresh token available");
  });

  it("drops only the tokens when the provider rejects the refresh token", async () => {
    await using h = await createTestHarness();
    expect(await configAfterRefresh(h, failingOAuth(invalidGrant()))).toEqual(settings);
  });

  it("keeps tokens on other failures", async () => {
    await using h = await createTestHarness();
    expect(await configAfterRefresh(h, failingOAuth(new Error("network down")))).toEqual(stored);
  });

  it("keeps tokens from a reconnect that happened during the refresh", async () => {
    await using h = await createTestHarness();
    const reconnected = { ...stored, accessToken: "access-new", refreshToken: "refresh-new" };
    const oauth = failingOAuth(invalidGrant(), async () => {
      (await h.container.plugins.setConfig(NAME, reconnected))._unsafeUnwrap();
    });
    expect(await configAfterRefresh(h, oauth)).toEqual(reconnected);
  });
});
