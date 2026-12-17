import { DateTime } from "luxon";
import * as R from "remeda";
import { ok, okAsync, Result, ResultAsync } from "neverthrow";
import { sql } from "kysely";
import {
  type CategorizedMemories,
  CreateMemoriesSchema,
  DeleteMemoriesSchema,
  EditMemoriesSchema,
  type LLMCreateMemory,
  type LLMEditMemory,
  type Memory,
  parseMemory,
} from "./schema.ts";
import { toFtsQuery } from "./fts.ts";
import { extractTag } from "../../utils/string.ts";
import { type AppError, dbError } from "../../errors.ts";
import { bindDeps } from "../../utils/bind-deps.ts";
import type { Deps } from "../../types/index.ts";
import type { PluginConfig } from "../plugins/index.ts";

type MemoryDeps = Deps<"config" | "db" | "log">;

const getAllMemories =
  ({ db }: MemoryDeps) =>
  ({
    includeDate = true,
    startDate = null,
  }: { includeDate?: boolean; startDate?: string | null } = {}) => {
    const datedQuery = () => {
      let query = db
        .selectFrom("memories")
        .selectAll()
        .where("date", "is not", null)
        .orderBy("date", "asc");

      if (startDate) {
        query = query
          .where("date", ">=", startDate)
          .where(sql`date(date)`, "<=", sql`date(${startDate}, '+7 days')`);
      }
      return query.execute();
    };

    const datelessQuery = () =>
      db.selectFrom("memories").selectAll().where("date", "is", null).execute();

    const fetchDated = includeDate
      ? ResultAsync.fromPromise(datedQuery(), dbError("Failed to fetch dated memories"))
      : ResultAsync.fromPromise(Promise.resolve([]), dbError("Failed to fetch dated memories"));

    return fetchDated
      .andThen((dated) =>
        ResultAsync.fromPromise(datelessQuery(), dbError("Failed to fetch dateless memories")).map(
          (dateless) => [...dated, ...dateless],
        ),
      )
      .andThen((rows) => Result.combine(rows.map(parseMemory)));
  };

const getRelevantMemories =
  ({ db, config }: MemoryDeps) =>
  (today?: DateTime): ResultAsync<CategorizedMemories, AppError> => {
    const t = today ?? DateTime.now().setZone(config.TIMEZONE).startOf("day");
    const todayStr = t.toFormat("yyyy-MM-dd");
    const weekAgoStr = t.minus({ days: 7 }).toFormat("yyyy-MM-dd");
    const weekAheadStr = t.plus({ days: 7 }).toFormat("yyyy-MM-dd");

    const datedQuery = () =>
      db
        .selectFrom("memories")
        .selectAll()
        .where("date", "is not", null)
        .where("date", ">=", weekAgoStr)
        .where("date", "<=", weekAheadStr)
        .orderBy("date", "asc")
        .execute();

    const datelessQuery = () =>
      db.selectFrom("memories").selectAll().where("date", "is", null).execute();

    return ResultAsync.combine([
      ResultAsync.fromPromise(datedQuery(), dbError("Failed to fetch dated memories")),
      ResultAsync.fromPromise(datelessQuery(), dbError("Failed to fetch dateless memories")),
    ]).andThen(([dated, dateless]) =>
      Result.combine([...dated.map(parseMemory), ...dateless.map(parseMemory)]).map((memories) => {
        const [datedParsed, general] = R.partition(memories, (m) => m.date !== null);
        const categorized = R.groupBy(datedParsed, (m) => {
          const dateStr = DateTime.fromJSDate(m.date!, { zone: "utc" }).toFormat("yyyy-MM-dd");
          if (dateStr === todayStr) return "today";
          return DateTime.fromJSDate(m.date!, { zone: "utc" }) < t ? "lastWeek" : "nextWeek";
        });
        return {
          today: categorized.today ?? [],
          lastWeek: categorized.lastWeek ?? [],
          nextWeek: categorized.nextWeek ?? [],
          general,
        };
      }),
    );
  };

export type SearchMemoriesParams = { query?: string; from?: string; to?: string; limit?: number };

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;

const clampLimit = (limit: number | undefined): number =>
  limit === undefined || !Number.isFinite(limit)
    ? DEFAULT_SEARCH_LIMIT
    : R.clamp(Math.trunc(limit), { min: 1, max: MAX_SEARCH_LIMIT });

const searchMemories =
  ({ db }: MemoryDeps) =>
  ({ query, from, to, limit }: SearchMemoriesParams = {}): ResultAsync<Memory[], AppError> => {
    const ftsQuery = query === undefined ? null : toFtsQuery(query);
    const conditions = [
      from ? sql`substr(m.date, 1, 10) >= ${from}` : null,
      to ? sql`substr(m.date, 1, 10) <= ${to}` : null,
    ].filter(R.isNonNullish);
    const hasRange = !R.isEmpty(conditions);
    const rangeClause = hasRange ? sql`and ${sql.join(conditions, sql` and `)}` : sql``;
    const n = clampLimit(limit);

    if (!ftsQuery && !hasRange) return okAsync([]);

    const statement = ftsQuery
      ? sql`
          select m.* from memories_fts
          join memories m on m.id = memories_fts.rowid
          where memories_fts match ${ftsQuery} ${rangeClause}
          order by bm25(memories_fts), m.id
          limit ${n}`
      : sql`
          select m.* from memories m
          where ${sql.join(conditions, sql` and `)}
          order by m.date, m.id
          limit ${n}`;

    return ResultAsync.fromPromise(
      statement.execute(db),
      dbError("Failed to search memories"),
    ).andThen(({ rows }) => Result.combine(rows.map(parseMemory)));
  };

export type PromptMemoriesParams = {
  inlineThreshold: number;
  daysBack: number;
  daysAhead: number;
  recentUndated: number;
  today?: DateTime;
};

export type PromptMemories = { memories: Memory[]; omitted: number };

const getPromptMemories =
  ({
    db,
    config,
    getAllMemories: getAll,
  }: MemoryDeps & { getAllMemories: ReturnType<typeof getAllMemories> }) =>
  ({
    inlineThreshold,
    daysBack,
    daysAhead,
    recentUndated,
    today,
  }: PromptMemoriesParams): ResultAsync<PromptMemories, AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("memories")
        .select(sql<number>`count(*)`.as("total"))
        .executeTakeFirstOrThrow(),
      dbError("Failed to count memories"),
    ).andThen(({ total }) => {
      if (total < inlineThreshold) return getAll().map((memories) => ({ memories, omitted: 0 }));

      const t = today ?? DateTime.now().setZone(config.TIMEZONE);
      const start = t.minus({ days: daysBack }).toFormat("yyyy-MM-dd");
      const end = t.plus({ days: daysAhead }).toFormat("yyyy-MM-dd");

      return ResultAsync.fromPromise(
        Promise.all([
          db
            .selectFrom("memories")
            .selectAll()
            .where(sql`substr(date, 1, 10)`, ">=", start)
            .where(sql`substr(date, 1, 10)`, "<=", end)
            .orderBy("date", "asc")
            .orderBy("id", "asc")
            .execute(),
          db
            .selectFrom("memories")
            .selectAll()
            .where("date", "is", null)
            .orderBy("lastModified", "desc")
            .orderBy("id", "desc")
            .limit(recentUndated)
            .execute(),
        ]),
        dbError("Failed to fetch prompt memories"),
      )
        .andThen(([dated, undated]) => Result.combine([...dated, ...undated].map(parseMemory)))
        .map((memories) => ({ memories, omitted: total - memories.length }));
    });

const tagSuffix = (m: Memory) => (m.tags?.length ? ` (${m.tags.join(", ")})` : "");

const formatMemoriesForPrompt = (memories: Memory[]) => {
  if (R.isEmpty(memories)) {
    return "No stored memories are available.";
  }

  const [dated, undated] = R.partition(memories, (m) => m.date !== null);

  const formatDated = (m: Memory) =>
    `- ${DateTime.fromJSDate(m.date!, { zone: "utc" }).toFormat(
      "yyyy-MM-dd",
    )} [ID: ${m.id}] - ${m.text}${tagSuffix(m)}`;

  const formatUndated = (m: Memory) => `- [ID: ${m.id}] - ${m.text}${tagSuffix(m)}`;

  return R.pipe(
    [
      R.isEmpty(dated) ? null : `Dated memories:\n${dated.map(formatDated).join("\n")}`,
      R.isEmpty(undated) ? null : `General memories:\n${undated.map(formatUndated).join("\n")}`,
    ],
    R.filter(R.isNonNullish),
    R.join("\n\n"),
  );
};

const formatCategorizedMemoriesForPrompt = (categorized: CategorizedMemories) => {
  const { today, lastWeek, nextWeek, general } = categorized;

  if ([today, lastWeek, nextWeek, general].every(R.isEmpty)) {
    return "No stored memories are available.";
  }

  const formatDated = (m: Memory) =>
    `- ${DateTime.fromJSDate(m.date!, { zone: "utc" }).toFormat(
      "yyyy-MM-dd",
    )} [ID: ${m.id}] - ${m.text}${tagSuffix(m)}`;

  const formatUndated = (m: Memory) => `- [ID: ${m.id}] - ${m.text}${tagSuffix(m)}`;

  return R.pipe(
    [
      R.isEmpty(today) ? null : `Today:\n${today.map(formatDated).join("\n")}`,
      R.isEmpty(lastWeek) ? null : `Recent (past week):\n${lastWeek.map(formatDated).join("\n")}`,
      R.isEmpty(nextWeek) ? null : `Upcoming (next week):\n${nextWeek.map(formatDated).join("\n")}`,
      R.isEmpty(general) ? null : `General background:\n${general.map(formatUndated).join("\n")}`,
    ],
    R.filter(R.isNonNullish),
    R.join("\n\n"),
  );
};

export type MemoryMessageAnalysis = {
  memories: LLMCreateMemory[];
  editMemories: LLMEditMemory[];
  deleteMemories: string[];
};

export const MEMORY_TAGS = ["createMemories", "editMemories", "deleteMemories"] as const;

const extractMemories = (messageText: string): Result<MemoryMessageAnalysis, never> => {
  const createJSON = extractTag("createMemories")(messageText ?? "");
  const editJSON = extractTag("editMemories")(messageText ?? "");
  const deleteJSON = extractTag("deleteMemories")(messageText ?? "");

  const toCreate = createJSON ? CreateMemoriesSchema.safeParse(createJSON) : null;
  const toEdit = editJSON ? EditMemoriesSchema.safeParse(editJSON) : null;
  const toDelete = deleteJSON ? DeleteMemoriesSchema.safeParse(deleteJSON) : null;

  return ok({
    memories: toCreate?.success ? toCreate.data : [],
    editMemories: toEdit?.success ? toEdit.data : [],
    deleteMemories: toDelete?.success ? toDelete.data : [],
  });
};

export type SavedMemory = { id: number; text: string; date: string | null };

export type CreateMemoriesResult = { saved: SavedMemory[]; skipped: LLMCreateMemory[] };

export type MemoryEdit = { id: number; text?: string; date?: string | null };

export type EditMemoryResult = { id: number; status: "updated" | "not_found" | "failed" };

export type DeleteMemoryResult = { id: number; status: "deleted" | "not_found" };

const dedupeKey = (date: string | null | undefined, text: string) =>
  JSON.stringify([date ?? null, text]);

const findSkipped = (inputs: LLMCreateMemory[], inserted: SavedMemory[]): LLMCreateMemory[] => {
  const insertedKeys = new Set(inserted.map((m) => dedupeKey(m.date, m.text)));
  return inputs.filter((m) => !insertedKeys.has(dedupeKey(m.date, m.text)));
};

const splitInBatchRepeats = (inputs: LLMCreateMemory[]) => {
  const isFirst = (m: LLMCreateMemory, i: number) =>
    inputs.findIndex((o) => dedupeKey(o.date, o.text) === dedupeKey(m.date, m.text)) === i;
  return {
    firsts: inputs.filter(isFirst),
    repeats: inputs.filter((m, i) => !isFirst(m, i)),
  };
};

const createMemories =
  ({ db, log }: MemoryDeps) =>
  (
    memories: LLMCreateMemory[],
    pluginConfig?: PluginConfig,
  ): ResultAsync<CreateMemoriesResult, AppError> => {
    if (R.isEmpty(memories)) return okAsync({ saved: [], skipped: [] });

    const toRow = (m: LLMCreateMemory) => ({
      date: m.date ?? null,
      text: m.text,
      source: pluginConfig?.pluginName ?? null,
      sourcePluginId: pluginConfig?.id ?? null,
      tags: m.tags ? JSON.stringify(m.tags) : null,
      externalId: m.externalId ?? null,
      original: m.original ?? null,
    });

    const [withExtId, allWithoutExtId] = R.partition(memories, (m) => !!m.externalId);
    const { firsts: withoutExtId, repeats } = splitInBatchRepeats(allWithoutExtId);
    const source = pluginConfig?.pluginName ?? null;

    const findExistingUndated = (): Promise<Set<string>> => {
      const texts = withoutExtId.filter((m) => !m.date).map((m) => m.text);
      if (R.isEmpty(texts)) return Promise.resolve(new Set());
      return db
        .selectFrom("memories")
        .select("text")
        .where("source", source === null ? "is" : "=", source)
        .where("date", "is", null)
        .where("externalId", "is", null)
        .where("text", "in", texts)
        .execute()
        .then((rows) => new Set(rows.map((r) => r.text)));
    };

    const upsertWithExtId = (): Promise<SavedMemory[]> =>
      R.isEmpty(withExtId)
        ? Promise.resolve([])
        : db
            .insertInto("memories")
            .values(withExtId.map(toRow))
            .onConflict((oc) =>
              oc
                .columns(["source", "externalId"])
                .where("externalId", "is not", null)
                .doUpdateSet({
                  date: sql`excluded.date`,
                  text: sql`excluded.text`,
                  tags: sql`excluded.tags`,
                  original: sql`excluded.original`,
                }),
            )
            .returning(["id", "text", "date"])
            .execute();

    const insertWithoutExtId = (toInsert: LLMCreateMemory[]): Promise<SavedMemory[]> =>
      R.isEmpty(toInsert)
        ? Promise.resolve([])
        : db
            .insertInto("memories")
            .values(toInsert.map(toRow))
            .onConflict((oc) =>
              // NOTE: to avoid duplicates, this will silently ignore conflicts; skipped rows are reported back
              oc.columns(["source", "date", "text"]).where("externalId", "is", null).doNothing(),
            )
            .returning(["id", "text", "date"])
            .execute();

    return ResultAsync.fromPromise(
      upsertWithExtId().then(async (upserted) => {
        const existingUndated = await findExistingUndated();
        const [alreadyStored, toInsert] = R.partition(
          withoutExtId,
          (m) => !m.date && existingUndated.has(m.text),
        );
        const inserted = await insertWithoutExtId(toInsert);
        return {
          saved: [...upserted, ...inserted],
          skipped: [...alreadyStored, ...findSkipped(toInsert, inserted), ...repeats],
        };
      }),
      dbError("Failed to create memories"),
    ).map(({ saved, skipped }) => {
      log.info(`Saved ${saved.length} memories, skipped ${skipped.length}`, {
        saved,
        skipped,
      });
      return { saved, skipped };
    });
  };

const editMemories =
  ({ db, log }: MemoryDeps) =>
  (edits: MemoryEdit[]): ResultAsync<EditMemoryResult[], AppError> => {
    const editOne = (edit: MemoryEdit): ResultAsync<EditMemoryResult, never> =>
      ResultAsync.fromPromise(
        db
          .updateTable("memories")
          .set(R.pickBy({ text: edit.text, date: edit.date }, R.isDefined))
          .where("id", "=", edit.id)
          .returning("id")
          .execute(),
        dbError("Failed to edit memory"),
      )
        .map(
          (rows): EditMemoryResult => ({
            id: edit.id,
            status: R.isEmpty(rows) ? "not_found" : "updated",
          }),
        )
        .orElse((error) => {
          log.warn(`Failed to edit memory ${edit.id}`, { edit, error });
          return okAsync<EditMemoryResult, never>({ id: edit.id, status: "failed" });
        });

    return edits
      .reduce<ResultAsync<EditMemoryResult[], never>>(
        (acc, edit) => acc.andThen((done) => editOne(edit).map((r) => [...done, r])),
        okAsync([]),
      )
      .map((results) => {
        if (!R.isEmpty(results)) log.info(`Edited ${edits.length} memories`, { results });
        return results;
      });
  };

const deleteMemories =
  ({ db, log }: MemoryDeps) =>
  (ids: number[]): ResultAsync<DeleteMemoryResult[], AppError> => {
    if (R.isEmpty(ids)) return okAsync([]);

    return ResultAsync.fromPromise(
      db.deleteFrom("memories").where("id", "in", ids).returning("id").execute(),
      dbError("Failed to delete memories"),
    ).map((rows) => {
      const deleted = new Set(rows.map((r) => r.id));
      const results = ids.map(
        (id): DeleteMemoryResult => ({ id, status: deleted.has(id) ? "deleted" : "not_found" }),
      );
      log.info(`Deleted ${deleted.size} memories`, { results });
      return results;
    });
  };

type UpdateMemoriesDeps = {
  createMemories: ReturnType<typeof createMemories>;
  editMemories: ReturnType<typeof editMemories>;
  deleteMemories: ReturnType<typeof deleteMemories>;
};

const parseIds = (ids: string[]): number[] =>
  ids.map((id) => parseInt(id, 10)).filter((id) => !isNaN(id));

const updateMemories =
  (fns: UpdateMemoriesDeps) =>
  (analysis: MemoryMessageAnalysis, pluginConfig?: PluginConfig): ResultAsync<void, AppError> =>
    fns
      .createMemories(analysis.memories, pluginConfig)
      .andThen(() =>
        fns.editMemories(
          analysis.editMemories.flatMap((m) =>
            parseIds([m.id]).map((id) => ({ id, text: m.text, date: m.date })),
          ),
        ),
      )
      .andThen(() => fns.deleteMemories(parseIds(analysis.deleteMemories)))
      .map(() => undefined);

type RemoveStaleOpts = {
  dateRange?: { start: string; end: string };
};

const removeStaleMemories =
  ({ db, log }: MemoryDeps) =>
  (
    source: string,
    currentExternalIds: string[],
    opts?: RemoveStaleOpts,
  ): ResultAsync<void, AppError> => {
    let query = db
      .deleteFrom("memories")
      .where("source", "=", source)
      .where("externalId", "is not", null);

    if (currentExternalIds.length > 0) {
      query = query.where("externalId", "not in", currentExternalIds);
    }

    if (opts?.dateRange) {
      query = query
        .where("date", ">=", opts.dateRange.start)
        .where("date", "<=", opts.dateRange.end);
    }

    return ResultAsync.fromPromise(
      query.executeTakeFirst().then((result) => {
        const count = Number(result.numDeletedRows);
        if (count > 0) {
          log.info`Removed ${count} stale memories for ${source}`;
        }
      }),
      dbError("Failed to remove stale memories"),
    );
  };

export const makeMemoryDomain = (deps: MemoryDeps) => {
  const writes = bindDeps(deps, {
    createMemories,
    editMemories,
    deleteMemories,
    removeStaleMemories,
  });
  const reads = bindDeps(deps, {
    getAllMemories,
    getRelevantMemories,
    searchMemories,
  });
  return {
    ...reads,
    getPromptMemories: getPromptMemories({ ...deps, getAllMemories: reads.getAllMemories }),
    ...writes,
    updateMemories: updateMemories(writes),
    extractMemories,
    formatMemoriesForPrompt,
    formatCategorizedMemoriesForPrompt,
  };
};

export { extractMemories };
export type MemoryDomain = ReturnType<typeof makeMemoryDomain>;
