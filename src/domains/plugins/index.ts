import type * as z from "zod";
import { err, ok, Result, ResultAsync } from "neverthrow";
import { parsePluginConfigRow, type PluginConfigRow } from "./schema.ts";
import { type AppError, appError, dbError } from "../../errors.ts";
import { bindDeps } from "../../utils/bind-deps.ts";
import type { Deps } from "../../types/index.ts";

type PluginsDeps = Deps<"db" | "log">;

export type PluginConfig<T = unknown> = {
  id: number;
  pluginName: string;
  config: T;
  enabled: boolean;
  createdAt: string;
  lastModified: string;
};

const notConfigured = (pluginName: string, detail = "", cause?: unknown) =>
  appError("plugin", `[${pluginName}] Plugin not configured${detail}`, cause);

const validateConfig =
  <T>(pluginName: string, schema?: z.ZodType<T>) =>
  (pc: PluginConfig<Record<string, unknown>>): Result<PluginConfig<T>, AppError> => {
    if (!schema) return ok(pc as PluginConfig<T>);

    const parsed = schema.safeParse(pc.config);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return err(
        notConfigured(pluginName, `: ${issue?.path.join(".")} ${issue?.message}`, parsed.error),
      );
    }
    return ok({ ...pc, config: { ...pc.config, ...parsed.data } as T });
  };

const getConfig =
  ({ db }: PluginsDeps) =>
  <T = unknown>(
    pluginName: string,
    schema?: z.ZodType<T>,
  ): ResultAsync<PluginConfig<T> | null, AppError> =>
    ResultAsync.fromPromise(
      db
        .selectFrom("pluginConfigs")
        .selectAll()
        .where("pluginName", "=", pluginName)
        .executeTakeFirst(),
      dbError("Failed to fetch plugin config"),
    ).andThen((row) => {
      if (!row) return ok(null);
      return parsePluginConfigRow(row)
        .map((parsed) => ({
          id: parsed.id,
          pluginName: parsed.pluginName,
          config: JSON.parse(parsed.config) as Record<string, unknown>,
          enabled: parsed.enabled,
          createdAt: parsed.createdAt,
          lastModified: parsed.lastModified,
        }))
        .andThen(validateConfig(pluginName, schema));
    });

const requireConfig =
  (deps: PluginsDeps) =>
  <T = unknown>(
    pluginName: string,
    schema?: z.ZodType<T>,
  ): ResultAsync<PluginConfig<T>, AppError> =>
    getConfig(deps)(pluginName, schema).andThen((pc) =>
      pc ? ok(pc) : err(notConfigured(pluginName)),
    );

const setConfig =
  ({ db, log }: PluginsDeps) =>
  <T>(pluginName: string, config: T, enabled?: boolean): ResultAsync<void, AppError> => {
    const configJson = JSON.stringify(config);
    return ResultAsync.fromPromise(
      db
        .insertInto("pluginConfigs")
        .values({
          pluginName,
          config: configJson,
          enabled: enabled !== undefined ? (enabled ? 1 : 0) : 1,
        })
        .onConflict((oc) =>
          oc.column("pluginName").doUpdateSet({
            config: configJson,
            ...(enabled !== undefined ? { enabled: enabled ? 1 : 0 } : {}),
          }),
        )
        .execute(),
      dbError("Failed to save plugin config"),
    ).map(() => {
      log.info`Saved config for plugin ${pluginName}`;
    });
  };

const setEnabled =
  ({ db, log }: PluginsDeps) =>
  (pluginName: string, enabled: boolean): ResultAsync<void, AppError> =>
    ResultAsync.fromPromise(
      db
        .insertInto("pluginConfigs")
        .values({
          pluginName,
          config: "{}",
          enabled: enabled ? 1 : 0,
        })
        .onConflict((oc) =>
          oc.column("pluginName").doUpdateSet({
            enabled: enabled ? 1 : 0,
          }),
        )
        .execute(),
      dbError("Failed to update plugin enabled state"),
    ).map(() => {
      log.info`Set plugin ${pluginName} enabled=${enabled}`;
    });

const listConfigs =
  ({ db }: PluginsDeps) =>
  (): ResultAsync<PluginConfigRow[], AppError> =>
    ResultAsync.fromPromise(
      db.selectFrom("pluginConfigs").selectAll().execute(),
      dbError("Failed to list plugin configs"),
    ).andThen((rows) => Result.combine(rows.map(parsePluginConfigRow)));

const deleteConfig =
  ({ db, log }: PluginsDeps) =>
  (pluginName: string): ResultAsync<void, AppError> =>
    ResultAsync.fromPromise(
      db.deleteFrom("pluginConfigs").where("pluginName", "=", pluginName).execute(),
      dbError("Failed to delete plugin config"),
    ).map(() => {
      log.info`Deleted config for plugin ${pluginName}`;
    });

// TS errors?
// export const makePluginsDomain = (deps: PluginsDeps) =>
//   R.pipe(
//     {
//       getConfig,
//       setConfig,
//       setEnabled,
//       listConfigs,
//       deleteConfig,
//     },
//     R.mapValues((f) => f(deps)),
//   );

export const makePluginsDomain = (deps: PluginsDeps) =>
  bindDeps(deps, { getConfig, requireConfig, setConfig, setEnabled, listConfigs, deleteConfig });

export type PluginsDomain = ReturnType<typeof makePluginsDomain>;
