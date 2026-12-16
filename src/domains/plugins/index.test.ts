import { afterAll, beforeAll, beforeEach, describe, it } from "@std/testing/bdd";
import { expect } from "@std/expect";
import * as z from "@zod/zod";
import { useHarness } from "../../utils/harness.ts";
import { makePluginsDomain, type PluginsDomain } from "./index.ts";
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
    plugins = makePluginsDomain({ db: harness.db, log: silentLogger });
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
});
