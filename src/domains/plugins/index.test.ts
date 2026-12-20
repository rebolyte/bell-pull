import { afterAll, beforeAll, beforeEach, describe, it } from "bun:test";
import { expect } from "bun:test";
import * as z from "zod";
import { useHarness } from "../../utils/harness.ts";
import { makePluginsDomain, type PluginsDomain } from "./index.ts";
import { testConfig } from "../../../tests/fixtures/config.ts";
import { secret } from "../../services/config-schema.ts";
import { collectSecretKeys, makeSecretsCodec } from "../../services/secrets.ts";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";

const schema = z.object({
  apiKey: z.string().min(1),
  units: z.enum(["imperial", "metric"]).default("imperial"),
});

describe("Plugins Domain", () => {
  const harness = useHarness();
  let plugins: PluginsDomain;

  beforeAll(async () => {
    await harness.setup();
  });

  beforeEach(async () => {
    await harness.db.deleteFrom("pluginConfigs").execute();
    plugins = makePluginsDomain({
      db: harness.db,
      log: silentLogger,
      secrets: makeSecretsCodec(testConfig.SECRETS_KEY, collectSecretKeys([schema])),
    });
  });

  afterAll(async () => {
    await harness.teardown();
  });

  describe("getConfig", () => {
    it("returns null when no config row exists, even with a schema", async () => {
      const result = await plugins.getConfig("missing", schema);

      expect(result._unsafeUnwrap()).toBeNull();
    });

    it("validates and applies defaults when given a schema", async () => {
      await plugins.setConfig("weather", { apiKey: "k" });

      const result = await plugins.getConfig("weather", schema);

      expect(result._unsafeUnwrap()?.config).toEqual({ apiKey: "k", units: "imperial" });
    });

    it("errors when config fails schema", async () => {
      await plugins.setEnabled("weather", true);

      const result = await plugins.getConfig("weather", schema);

      expect(result.isErr()).toBe(true);
    });
  });

  describe("requireConfig", () => {
    it("errors when no config row exists", async () => {
      const result = await plugins.requireConfig("missing", schema);

      expect(result._unsafeUnwrapErr().message).toBe("[missing] Plugin not configured");
    });

    it("errors with field detail when config fails schema", async () => {
      await plugins.setEnabled("weather", true);

      const result = await plugins.requireConfig("weather", schema);

      expect(result._unsafeUnwrapErr().message).toContain(
        "[weather] Plugin not configured: apiKey",
      );
    });

    it("applies schema defaults", async () => {
      await plugins.setConfig("weather", { apiKey: "k" });

      const result = await plugins.requireConfig("weather", schema);

      expect(result._unsafeUnwrap().config).toEqual({ apiKey: "k", units: "imperial" });
    });

    it("keeps keys the schema does not know so write-backs don't drop them", async () => {
      await plugins.setConfig("weather", { apiKey: "k", extra: 1 });

      const result = await plugins.requireConfig("weather", schema);

      expect(result._unsafeUnwrap().config).toMatchObject({ apiKey: "k", extra: 1 });
    });

    it("returns the row unvalidated without a schema", async () => {
      await plugins.setConfig("raw", { anything: true });

      const result = await plugins.requireConfig<{ anything: boolean }>("raw");

      expect(result._unsafeUnwrap()).toMatchObject({
        pluginName: "raw",
        config: { anything: true },
      });
    });
  });

  describe("secrets at rest", () => {
    const rawConfig = async (name: string) =>
      JSON.parse(
        (
          await harness.db
            .selectFrom("pluginConfigs")
            .select("config")
            .where("pluginName", "=", name)
            .executeTakeFirstOrThrow()
        ).config,
      ) as Record<string, unknown>;

    const withSecretField = () =>
      makePluginsDomain({
        db: harness.db,
        log: silentLogger,
        secrets: makeSecretsCodec(
          testConfig.SECRETS_KEY,
          collectSecretKeys([z.object({ apiKey: secret(z.string()) })]),
        ),
      });

    it("stores secret fields encrypted and reads them back as plaintext", async () => {
      plugins = withSecretField();
      await plugins.setConfig("weather", { apiKey: "k", accessToken: "tok", city: "sf" });

      const raw = await rawConfig("weather");
      expect(raw.apiKey).toStartWith("enc:v1:");
      expect(raw.accessToken).toStartWith("enc:v1:");
      expect(raw.city).toBe("sf");

      const read = (await plugins.getConfig("weather"))._unsafeUnwrap();
      expect(read?.config).toEqual({ apiKey: "k", accessToken: "tok", city: "sf" });
      const listed = (await plugins.listConfigs())._unsafeUnwrap();
      expect(JSON.parse(listed[0]!.config)).toEqual(read?.config);
    });

    it("reads legacy plaintext rows", async () => {
      plugins = withSecretField();
      await harness.db
        .insertInto("pluginConfigs")
        .values({ pluginName: "old", config: JSON.stringify({ apiKey: "plain" }), enabled: 1 })
        .execute();

      expect((await plugins.getConfig("old"))._unsafeUnwrap()?.config).toEqual({ apiKey: "plain" });
    });

    it("errs on tampered ciphertext without echoing secrets", async () => {
      plugins = withSecretField();
      await plugins.setConfig("weather", { apiKey: "k" });
      await harness.db
        .updateTable("pluginConfigs")
        .set({ config: JSON.stringify({ apiKey: "enc:v1:AAAAAAAAAAAAAAAA:AAAA" }) })
        .execute();

      expect((await plugins.getConfig("weather")).isErr()).toBe(true);
    });
  });
});
