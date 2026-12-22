import {
  CamelCasePlugin,
  Generated,
  Kysely,
  sql,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";
import { ResultAsync } from "neverthrow";
import { type AppError, dbError } from "../errors.ts";
import { NodeSqliteDriver } from "./sqlite.ts";

export interface MemoriesTable {
  id: Generated<number>;
  date: string | null;
  text: string;
  source: string | null;
  tags: string | null; // JSON array
  createdAt: Generated<string>;
  lastModified: Generated<string>;
  sourcePluginId: number | null;
  externalId: string | null;
  original: string | null;
}

export interface MessagesTable {
  id: Generated<number>;
  chatId: string;
  senderId: string;
  senderName: string;
  message: string;
  isBot: number;
  llmContext: string | null;
  llmRequest: string | null; // JSON
  createdAt: Generated<string>;
}

export interface PluginConfigsTable {
  id: Generated<number>;
  pluginName: string;
  config: string; // JSON object
  enabled: number;
  createdAt: Generated<string>;
  lastModified: Generated<string>;
}

export interface ArchiveTable {
  id: Generated<number>;
  tableName: string;
  recordId: string;
  data: string; // JSON
  archivedAt: Generated<string>;
  causedByTable: string | null;
  causedById: string | null;
}

export interface MetricsTable {
  id: Generated<number>;
  date: string;
  metric: string;
  value: number;
  unit: string | null;
  description: string | null;
  source: string;
  sourcePluginId: number | null;
  createdAt: Generated<string>;
  lastModified: Generated<string>;
}

export interface CronLogTable {
  id: Generated<number>;
  jobName: string;
  state: number;
  result: string | null;
  error: string | null;
  durationMs: number | null;
  createdAt: Generated<string>;
}

export interface DatabaseSchema {
  memories: MemoriesTable;
  messages: MessagesTable;
  pluginConfigs: PluginConfigsTable;
  archive: ArchiveTable;
  metrics: MetricsTable;
  cronLog: CronLogTable;
}

export type Database = Kysely<DatabaseSchema>;

export const createDatabase = (path: string): Database =>
  new Kysely<DatabaseSchema>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new NodeSqliteDriver(path),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
    plugins: [new CamelCasePlugin()],
  });

export type DatabaseStats = {
  bytes: number;
  memories: number;
  messages: number;
  metrics: number;
  cronRuns: number;
};

export const getDatabaseStats = (db: Database): ResultAsync<DatabaseStats, AppError> =>
  ResultAsync.fromPromise(
    sql<DatabaseStats>`
      select
        (select page_count * page_size from pragma_page_count(), pragma_page_size()) as bytes,
        (select count(*) from memories) as memories,
        (select count(*) from messages) as messages,
        (select count(*) from metrics) as metrics,
        (select count(*) from cron_log) as cron_runs
    `
      .execute(db)
      .then(({ rows }) => rows[0]),
    dbError("Failed to read database stats"),
  );
