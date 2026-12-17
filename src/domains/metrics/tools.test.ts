import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { errAsync } from "neverthrow";
import { useHarness } from "../../utils/harness.ts";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import { appError } from "../../errors.ts";
import type { PluginConfig } from "../plugins/index.ts";
import { makeMetricsDomain } from "./index.ts";
import type { Outcome, ToolContext } from "../tools.ts";
import { parseMetricsCall, runMetricsTool, type MetricsToolFns } from "./tools.ts";

const ctx: ToolContext = { today: "2026-12-16" };

describe("metrics tools", () => {
  const harness = useHarness();
  let fns: MetricsToolFns;
  const run = async (
    name: string,
    input: unknown,
    override: Partial<MetricsToolFns> = {},
    c = ctx,
  ): Promise<Outcome> =>
    (
      await runMetricsTool({ ...fns, ...override, ctx: c })(
        parseMetricsCall({ id: "tu_1", name, input }),
      )
    )._unsafeUnwrap();

  beforeAll(async () => {
    await harness.setup();
  });

  beforeEach(async () => {
    await harness.reset();
    fns = { ...makeMetricsDomain({ db: harness.db, log: silentLogger }), log: silentLogger };
  });

  afterAll(async () => {
    await harness.teardown();
  });

  const rows = () => harness.db.selectFrom("metrics").selectAll().execute();

  describe("invalid and unknown", () => {
    const cases: [string, string, unknown][] = [
      ["wrong type", "record_metrics", { metrics: [{ metric: "mood", value: "8" }] }],
      ["empty array", "record_metrics", { metrics: [] }],
      [
        "bad date",
        "record_metrics",
        { metrics: [{ metric: "mood", value: 1, date: "2026-02-30" }] },
      ],
      ["delete missing date", "delete_metrics", { metrics: [{ metric: "mood" }] }],
      ["extra key", "record_metrics", { metrics: [{ metric: "m", value: 1, source: "x" }] }],
    ];
    for (const [label, name, input] of cases) {
      it(`${label} fails without touching the db`, async () => {
        expect(await run(name, input)).toMatchObject({ kind: "failed", failed: 1 });
        expect(await rows()).toEqual([]);
      });
    }

    it("unknown tool incl. toString", async () => {
      expect(await run("nope", {})).toMatchObject({ kind: "failed" });
      expect(await run("toString", {})).toMatchObject({
        kind: "failed",
        error: "unknown tool: toString",
      });
    });
  });

  describe("record_metrics", () => {
    it("records with date and source defaults", async () => {
      const o = await run("record_metrics", {
        metrics: [
          { metric: "mood", value: 8, unit: "score" },
          { metric: "energy", value: 6 },
        ],
      });
      expect(o).toMatchObject({
        kind: "done",
        summary: "recorded mood 2026-12-16: 8 score\nrecorded energy 2026-12-16: 6",
        changed: 2,
        failed: 0,
      });
      const saved = await rows();
      expect(saved.map((r) => [r.date, r.source, r.sourcePluginId])).toEqual([
        ["2026-12-16", "conversation", null],
        ["2026-12-16", "conversation", null],
      ]);
    });

    it("keeps the last entry per metric and date", async () => {
      const o = await run("record_metrics", {
        metrics: [
          { metric: "mood", value: 3 },
          { metric: "energy", value: 6 },
          { metric: "mood", value: 9, date: "2026-12-16" },
        ],
      });
      expect(o).toMatchObject({
        kind: "done",
        summary: "recorded energy 2026-12-16: 6\nrecorded mood 2026-12-16: 9",
        changed: 2,
      });
      const saved = await rows();
      expect(saved.map((r) => [r.metric, r.value])).toEqual([
        ["energy", 6],
        ["mood", 9],
      ]);
    });

    it("uses given date and pluginConfig source", async () => {
      await run(
        "record_metrics",
        { metrics: [{ metric: "mood", value: 7, date: "2026-12-10" }] },
        {},
        { ...ctx, pluginConfig: { pluginName: "tg", id: 4 } as PluginConfig },
      );
      const [r] = await rows();
      expect([r!.date, r!.source, r!.sourcePluginId]).toEqual(["2026-12-10", "tg", 4]);
    });

    it("db error fails whole call without leaking detail", async () => {
      const o = await run(
        "record_metrics",
        {
          metrics: [
            { metric: "a", value: 1 },
            { metric: "b", value: 2 },
          ],
        },
        { record: () => errAsync(appError("db", "INSERT INTO metrics secret")) },
      );
      expect(o).toMatchObject({
        kind: "failed",
        error: "database error, nothing was recorded",
        failed: 2,
      });
    });
  });

  describe("delete_metrics", () => {
    it("deletes and reports not found", async () => {
      await run("record_metrics", { metrics: [{ metric: "mood", value: 8 }] });
      const o = await run("delete_metrics", {
        metrics: [
          { metric: "mood", date: "2026-12-16" },
          { metric: "mood", date: "2026-12-01" },
        ],
      });
      expect(o).toMatchObject({
        kind: "done",
        summary: "deleted mood 2026-12-16\nnot found: mood 2026-12-01",
        changed: 1,
        failed: 1,
      });
      expect(await rows()).toEqual([]);
    });

    it("duplicate entries are reported once", async () => {
      await run("record_metrics", { metrics: [{ metric: "mood", value: 8 }] });
      const o = await run("delete_metrics", {
        metrics: [
          { metric: "mood", date: "2026-12-16" },
          { metric: "mood", date: "2026-12-16" },
        ],
      });
      expect(o).toMatchObject({ kind: "done", summary: "deleted mood 2026-12-16", changed: 1 });
    });

    it("all not found is failed", async () => {
      expect(
        await run("delete_metrics", { metrics: [{ metric: "mood", date: "2026-12-01" }] }),
      ).toMatchObject({ kind: "failed", error: "not found: mood 2026-12-01", failed: 1 });
    });

    it("db error fails whole call", async () => {
      const o = await run(
        "delete_metrics",
        { metrics: [{ metric: "a", date: "2026-12-01" }] },
        { deleteMetrics: () => errAsync(appError("db", "DELETE")) },
      );
      expect(o).toMatchObject({
        kind: "failed",
        error: "database error, nothing was deleted",
        failed: 1,
      });
    });
  });
});
