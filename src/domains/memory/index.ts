import { DateTime } from "luxon";
import * as R from "remeda";
import { okAsync, Result, ResultAsync } from "neverthrow";
import { sql } from "kysely";
import {
  type CategorizedMemories,
  type NewMemory,
  type Memory,
  parseMemory,
  toInsert,
} from "./schema.ts";
import { toFtsQuery } from "./fts.ts";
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

const listMemories =
  ({ db }: MemoryDeps) =>
  ({ limit, offset }: { limit: number; offset: number }): ResultAsync<Memory[], AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("memories")
        .selectAll()
        .orderBy("id", "desc")
        .limit(limit)
        .offset(offset)
        .execute(),
      dbError("Failed to list memories"),
    ).andThen((rows) => Result.combine(rows.map(parseMemory)));

const countMemories =
  ({ db }: MemoryDeps) =>
  (): ResultAsync<number, AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("memories")
        .select(sql<number>`count(*)`.as("total"))
        .executeTakeFirstOrThrow(),
      dbError("Failed to count memories"),
    ).map(({ total }) => total);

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

const searchMemories =
  ({ db }: MemoryDeps) =>
  ({
    query,
    from,
    to,
    limit = 20,
  }: { query?: string; from?: string; to?: string; limit?: number } = {}): ResultAsync<
    Memory[],
    AppError
  > => {
    const ftsQuery = query === undefined ? null : toFtsQuery(query);
    const conditions = [
      from ? sql`substr(m.date, 1, 10) >= ${from}` : null,
      to ? sql`substr(m.date, 1, 10) <= ${to}` : null,
    ].filter(R.isNonNullish);
    const hasRange = !R.isEmpty(conditions);
    const rangeClause = hasRange ? sql`and ${sql.join(conditions, sql` and `)}` : sql``;
    const n = R.clamp(limit, { min: 1, max: 50 });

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
  }: {
    inlineThreshold: number;
    daysBack: number;
    daysAhead: number;
    recentUndated: number;
    today?: DateTime;
  }): ResultAsync<{ memories: Memory[]; omitted: number }, AppError> =>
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

const tagSuffix = (m: Memory) => (m.tags?.length ? ` [tags: ${m.tags.join(", ")}]` : "");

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

const createMemories =
  ({ db, log }: MemoryDeps) =>
  (
    memories: NewMemory[],
    pluginConfig?: PluginConfig,
  ): ResultAsync<{ id: number; text: string; date: string | null }[], AppError> => {
    if (R.isEmpty(memories)) return okAsync([]);

    const rows = memories.map((memory) =>
      toInsert({
        ...memory,
        source: pluginConfig?.pluginName,
        sourcePluginId: pluginConfig?.id,
      }),
    );

    // NOTE: to avoid duplicates, this will silently ignore conflicts; only saved rows are returned
    const statement = sql<{ id: number; text: string; date: string | null }>`
      ${db.insertInto("memories").values(rows)}
      ON CONFLICT (source, external_id) WHERE external_id IS NOT NULL
      DO UPDATE SET date = excluded.date, text = excluded.text,
                    tags = excluded.tags, original = excluded.original
      ON CONFLICT DO NOTHING
      RETURNING id, text, date
    `;

    return ResultAsync.fromPromise(statement.execute(db), dbError("Failed to create memories")).map(
      ({ rows: saved }) => {
        log.info`Saved ${saved.length} of ${memories.length} memories`;
        return saved;
      },
    );
  };

const editMemory =
  ({ db }: MemoryDeps) =>
  ({ id, ...patch }: { id: number; text?: string; date?: string | null }) =>
    ResultAsync.fromPromise(
      db
        .updateTable("memories")
        .set(R.pickBy(patch, R.isDefined))
        .where("id", "=", id)
        .returning("id")
        .executeTakeFirst(),
      dbError("Failed to edit memory"),
    ).map((row) => row !== undefined);

const deleteMemories =
  ({ db, log }: MemoryDeps) =>
  (ids: number[]) =>
    ResultAsync.fromPromise(
      db.deleteFrom("memories").where("id", "in", ids).returning("id").execute(),
      dbError("Failed to delete memories"),
    ).map((rows) => {
      log.info`Deleted ${rows.length} memories`;
      return rows.map((row) => row.id);
    });

const removeStaleMemories =
  ({ db, log }: MemoryDeps) =>
  (
    source: string,
    currentExternalIds: string[],
    opts?: { dateRange?: { start: string; end: string } },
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
    editMemory,
    deleteMemories,
    removeStaleMemories,
  });
  const reads = bindDeps(deps, {
    getAllMemories,
    listMemories,
    countMemories,
    getRelevantMemories,
    searchMemories,
  });
  return {
    ...reads,
    getPromptMemories: getPromptMemories({ ...deps, getAllMemories: reads.getAllMemories }),
    ...writes,
    formatMemoriesForPrompt,
    formatCategorizedMemoriesForPrompt,
  };
};

export type MemoryDomain = ReturnType<typeof makeMemoryDomain>;
