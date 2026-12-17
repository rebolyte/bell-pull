import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { errAsync } from "neverthrow";
import { useHarness } from "../../utils/harness.ts";
import { silentLogger } from "../../../tests/fixtures/mocks.ts";
import type { AppConfig } from "../../services/config.ts";
import { appError } from "../../errors.ts";
import type { PluginConfig } from "../plugins/index.ts";
import { makeMemoryDomain } from "./index.ts";
import type { Outcome, ToolContext } from "../tools.ts";
import { parseMemoryCall, runMemoryTool, type MemoryToolFns } from "./tools.ts";

const ctx: ToolContext = { today: "2026-12-16" };

const call = (name: string, input: unknown) => ({ id: "tu_1", name, input });

describe("memory tools", () => {
  const harness = useHarness();
  let fns: MemoryToolFns;
  const run = async (
    name: string,
    input: unknown,
    override: Partial<MemoryToolFns> = {},
    c = ctx,
  ): Promise<Outcome> =>
    (
      await runMemoryTool({ ...fns, ...override, ctx: c })(parseMemoryCall(call(name, input)))
    )._unsafeUnwrap();

  beforeAll(async () => {
    await harness.setup();
  });

  beforeEach(async () => {
    await harness.reset();
    fns = {
      ...makeMemoryDomain({ config: {} as AppConfig, db: harness.db, log: silentLogger }),
      log: silentLogger,
    };
  });

  afterAll(async () => {
    await harness.teardown();
  });

  const seed = async (...texts: string[]) =>
    (await fns.createMemories(texts.map((text) => ({ text }))))._unsafeUnwrap().saved;

  describe("invalid and unknown", () => {
    const cases: [string, string, unknown][] = [
      ["wrong type", "delete_memories", { ids: ["1"] }],
      ["empty array", "create_memories", { memories: [] }],
      ["empty ids", "delete_memories", { ids: [] }],
      ["edit without fields", "edit_memories", { edits: [{ id: 1 }] }],
      ["search without criteria", "search_memories", {}],
      ["bad date", "create_memories", { memories: [{ text: "x", date: "2026-02-30" }] }],
      ["extra key", "create_memories", { memories: [{ text: "x", externalId: "e" }] }],
    ];
    for (const [label, name, input] of cases) {
      it(`${label} fails without touching the db`, async () => {
        const o = await run(name, input);
        expect(o).toMatchObject({ kind: "failed", failed: 1 });
        expect(await harness.db.selectFrom("memories").selectAll().execute()).toEqual([]);
      });
    }

    it("unknown tool incl. toString", async () => {
      expect(await run("nope", {})).toMatchObject({ kind: "failed", error: "unknown tool: nope" });
      expect(await run("toString", {})).toMatchObject({ kind: "failed", failed: 1 });
    });
  });

  describe("create_memories", () => {
    it("saves dated and undated with lines", async () => {
      const o = await run("create_memories", {
        memories: [
          { text: "dentist", date: "2026-12-20", tags: ["health"] },
          { text: "likes tea" },
        ],
      });
      const rows = await harness.db.selectFrom("memories").select(["id", "text"]).execute();
      const id = (t: string) => rows.find((r) => r.text === t)?.id;
      expect(o).toEqual({
        kind: "done",
        call: call("create_memories", expect.anything()),
        summary: `saved #${id("dentist")}: 2026-12-20 dentist\nsaved #${id("likes tea")}: likes tea`,
        changed: 2,
        failed: 0,
      });
    });

    it("duplicates are neither changed nor failed", async () => {
      await run("create_memories", { memories: [{ text: "likes oat milk" }] });
      const o = await run("create_memories", {
        memories: [{ text: "likes oat milk" }, { text: "new" }],
      });
      expect(o).toMatchObject({ kind: "done", changed: 1, failed: 0 });
      expect(o.kind === "done" && o.summary).toContain(
        "already stored, not saved again: likes oat milk",
      );
    });

    it("all duplicates is still done", async () => {
      await run("create_memories", { memories: [{ text: "a" }] });
      const o = await run("create_memories", { memories: [{ text: "a" }] });
      expect(o).toMatchObject({ kind: "done", changed: 0, failed: 0 });
    });

    it("passes pluginConfig as source", async () => {
      await run(
        "create_memories",
        { memories: [{ text: "a" }] },
        {},
        { ...ctx, pluginConfig: { pluginName: "tg", id: 3 } as PluginConfig },
      );
      const row = await harness.db.selectFrom("memories").selectAll().executeTakeFirstOrThrow();
      expect(row.source).toBe("tg");
      expect(row.sourcePluginId).toBe(3);
    });

    it("db error fails whole call without leaking detail", async () => {
      const o = await run(
        "create_memories",
        { memories: [{ text: "a" }, { text: "b" }] },
        {
          createMemories: () => errAsync(appError("db", "SELECT secret FROM x", new Error("boom"))),
        },
      );
      expect(o).toEqual({
        kind: "failed",
        call: call("create_memories", expect.anything()),
        error: "database error, nothing was saved",
        failed: 2,
      });
    });
  });

  describe("edit_memories", () => {
    it("updates text and clears date", async () => {
      const [m] = await seed("old");
      const o = await run("edit_memories", { edits: [{ id: m!.id, text: "new", date: null }] });
      expect(o).toMatchObject({
        kind: "done",
        summary: `updated #${m!.id}`,
        changed: 1,
        failed: 0,
      });
    });

    it("partial failure is done", async () => {
      const [m] = await seed("old");
      const o = await run("edit_memories", {
        edits: [
          { id: m!.id, text: "new" },
          { id: 999, text: "x" },
        ],
      });
      expect(o).toMatchObject({
        kind: "done",
        summary: `updated #${m!.id}\nnot found: #999`,
        changed: 1,
        failed: 1,
      });
    });

    it("all not found is failed with same lines", async () => {
      const o = await run("edit_memories", {
        edits: [
          { id: 998, text: "x" },
          { id: 999, date: null },
        ],
      });
      expect(o).toMatchObject({
        kind: "failed",
        error: "not found: #998\nnot found: #999",
        failed: 2,
      });
    });

    it("per-item db failure reads could not update", async () => {
      const o = await run(
        "edit_memories",
        { edits: [{ id: 8, text: "x" }] },
        { editMemories: () => errAsync(appError("db", "x")) },
      );
      expect(o).toMatchObject({ kind: "failed", error: "database error, nothing was updated" });
      const o2 = await run(
        "edit_memories",
        { edits: [{ id: 8, text: "x" }] },
        {
          editMemories: () =>
            fns.editMemories([]).map(() => [{ id: 8, status: "failed" as const }]),
        },
      );
      expect(o2).toMatchObject({ kind: "failed", error: "could not update #8", failed: 1 });
    });
  });

  describe("delete_memories", () => {
    it("deletes and reports not found", async () => {
      const [m] = await seed("a");
      const o = await run("delete_memories", { ids: [m!.id, 999] });
      expect(o).toMatchObject({
        kind: "done",
        summary: `deleted #${m!.id}\nnot found: #999`,
        changed: 1,
        failed: 1,
      });
    });

    it("duplicate ids are reported once", async () => {
      const [m] = await seed("a");
      const o = await run("delete_memories", { ids: [m!.id, m!.id] });
      expect(o).toMatchObject({
        kind: "done",
        summary: `deleted #${m!.id}`,
        changed: 1,
        failed: 0,
      });
    });

    it("all not found is failed", async () => {
      expect(await run("delete_memories", { ids: [999] })).toMatchObject({
        kind: "failed",
        error: "not found: #999",
        failed: 1,
      });
    });

    it("db error fails whole call", async () => {
      const o = await run(
        "delete_memories",
        { ids: [1, 2, 3] },
        { deleteMemories: () => errAsync(appError("db", "DELETE FROM memories")) },
      );
      expect(o).toMatchObject({
        kind: "failed",
        error: "database error, nothing was deleted",
        failed: 3,
      });
    });
  });

  describe("search_memories", () => {
    it("formats matches", async () => {
      await fns.createMemories([
        { text: "dentist appointment", date: "2026-12-20" },
        { text: "likes oat milk" },
      ]);
      const o = await run("search_memories", { query: "dentist" });
      expect(o).toMatchObject({ kind: "done", changed: 0, failed: 0 });
      expect(o.kind === "done" && o.summary).toMatch(
        /^Dated memories:\n- 2026-12-20 \[ID: \d+\] - dentist appointment$/,
      );
    });

    it("searches by date range", async () => {
      await fns.createMemories([
        { text: "a", date: "2026-12-20" },
        { text: "b", date: "2027-01-01" },
      ]);
      const o = await run("search_memories", { from: "2026-12-01", to: "2026-12-31" });
      expect(o.kind === "done" && o.summary).toContain("a");
      expect(o.kind === "done" && o.summary).not.toContain("- b");
    });

    it("limit above 50 is accepted and clamped", async () => {
      await seed("alpha");
      const o = await run("search_memories", { query: "alpha", limit: 100 });
      expect(o).toMatchObject({ kind: "done" });
      expect(o.kind === "done" && o.summary).toContain("alpha");
    });

    it("empty result", async () => {
      expect(await run("search_memories", { query: "zzz" })).toMatchObject({
        kind: "done",
        summary: "No memories matched.",
        changed: 0,
        failed: 0,
      });
    });

    it("db error fails", async () => {
      const o = await run(
        "search_memories",
        { query: "x" },
        { searchMemories: () => errAsync(appError("db", "select * from fts")) },
      );
      expect(o).toMatchObject({
        kind: "failed",
        error: "database error, search failed",
        failed: 1,
      });
    });
  });
});
