import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import { useHarness } from "../../utils/harness.ts";
import { makeMetricsDomain, type MetricsDomain } from "./index.ts";

describe("Metrics Domain", () => {
  const harness = useHarness();
  let metrics: MetricsDomain;

  beforeAll(async () => {
    await harness.setup();
  });

  beforeEach(async () => {
    await harness.reset();
    metrics = makeMetricsDomain({ db: harness.db, log: silentLogger });
  });

  afterAll(async () => {
    await harness.teardown();
  });

  const rows = () =>
    harness.db
      .selectFrom("metrics")
      .select(["date", "metric", "value", "unit", "source"])
      .orderBy("date")
      .orderBy("source")
      .execute();

  describe("record", () => {
    it("keeps the last reading per date, metric and source, in the batch and across calls", async () => {
      const first = { date: "2024-06-15", metric: "steps", value: 1, unit: "count", source: "a" };
      const other = { ...first, value: 3, source: "b" };
      const correction = { ...first, value: 2 };

      const result = await metrics.record([first, other, correction]);

      expect(result._unsafeUnwrap()).toEqual({ recorded: 2, entries: [other, correction] });
      expect(await rows()).toEqual([correction, other]);

      const later = { ...first, value: 9, unit: "n" };
      const nextDay = { date: "2024-06-16", metric: "steps", value: 2, source: "a" };
      expect((await metrics.record([later, nextDay]))._unsafeUnwrap().recorded).toBe(2);
      expect(await rows()).toEqual([later, other, { ...nextDay, unit: null }]);
      expect((await metrics.record([]))._unsafeUnwrap()).toEqual({ recorded: 0, entries: [] });
    });
  });

  describe("query", () => {
    it("merges the metric, source and date filters", async () => {
      const entry = (date: string, metric: string, source: string) => ({
        date,
        metric,
        source,
        value: 1,
      });
      await metrics.record([
        entry("2024-06-10", "steps", "apple-health"),
        entry("2024-06-12", "steps", "apple-health"),
        entry("2024-06-12", "steps", "strava"),
        entry("2024-06-12", "sleep", "apple-health"),
        entry("2024-06-20", "steps", "apple-health"),
      ]);

      const query = async (filter: Parameters<MetricsDomain["query"]>[0]) =>
        (await metrics.query(filter))
          ._unsafeUnwrap()
          .map((m) => `${m.date} ${m.metric} ${m.source}`);

      expect(await query({ from: "2024-06-10", to: "2024-06-12" })).toHaveLength(4);
      expect(
        await query({
          metric: "steps",
          source: "apple-health",
          from: "2024-06-11",
          to: "2024-06-20",
        }),
      ).toEqual(["2024-06-12 steps apple-health", "2024-06-20 steps apple-health"]);
    });
  });

  describe("trends", () => {
    const periods = {
      from: "2024-06-08",
      to: "2024-06-14",
      priorFrom: "2024-06-01",
      priorTo: "2024-06-07",
    };
    const steps = (date: string, value: number) => ({
      date,
      metric: "steps",
      value,
      unit: "count",
      source: "apple-health",
    });

    it("compares each period's average, with and without prior data", async () => {
      await metrics.record([steps("2024-06-08", 9000), steps("2024-06-09", 10000)]);
      const [noPrior] = (await metrics.trends(periods))._unsafeUnwrap();
      expect(noPrior.deltaPercent).toBeNull();
      expect(noPrior.prior.count).toBe(0);

      await metrics.record([steps("2024-06-01", 7000), steps("2024-06-02", 8000)]);
      const [trend] = (await metrics.trends(periods))._unsafeUnwrap();
      expect(trend).toMatchObject({
        metric: "steps",
        current: { avg: 9500 },
        prior: { avg: 7500 },
      });
      expect(trend.deltaPercent).toBeCloseTo(26.67, 1);
    });
  });

  describe("deleteMetrics", () => {
    it("deletes one date across all sources and reports missing targets once, in order", async () => {
      const mood = (date: string, source: string) => ({ date, metric: "mood", value: 8, source });
      await metrics.record([
        mood("2024-06-15", "conversation"),
        mood("2024-06-15", "other"),
        mood("2024-06-16", "conversation"),
      ]);

      const result = await metrics.deleteMetrics([
        { metric: "nope", date: "2024-06-15" },
        { metric: "mood", date: "2024-06-15" },
        { metric: "mood", date: "2024-06-15" },
      ]);

      expect(result._unsafeUnwrap()).toEqual([
        { metric: "nope", date: "2024-06-15", status: "not_found", deleted: 0 },
        { metric: "mood", date: "2024-06-15", status: "deleted", deleted: 2 },
      ]);
      expect((await rows()).map((r) => r.date)).toEqual(["2024-06-16"]);
      expect((await metrics.deleteMetrics([]))._unsafeUnwrap()).toEqual([]);
    });
  });
});
