import * as R from "remeda";
import * as z from "zod";
import type { ResultAsync } from "neverthrow";
import type { AppError } from "../errors.ts";
import type { Deps } from "../types/index.ts";
import { parseToResult } from "../utils/validate.ts";

// stored next to plugin settings, under a name no plugin uses
const SETTINGS_NAME = "app";

const settingsSchema = z.object({
  ANTHROPIC_MODEL: z.string().min(1),
  TIMEZONE: z.string().min(1),
});

export type Settings = z.infer<typeof settingsSchema>;

export const parseSettings = parseToResult(settingsSchema);

type SettingsDeps = Deps<"config" | "plugins">;

// the one place config is mutated: every service shares this object and reads it on each call
const applySettings = ({ config }: SettingsDeps, settings: Settings) => {
  Object.assign(config, R.pick(settings, ["ANTHROPIC_MODEL", "TIMEZONE"]));
};

export const loadSettings = (deps: SettingsDeps & Deps<"log">): Promise<void> =>
  deps.plugins.getConfig(SETTINGS_NAME, settingsSchema).match(
    (stored) => {
      if (stored) applySettings(deps, stored.config);
    },
    (error) => {
      deps.log.error("Failed to load settings, using environment values", { error });
    },
  );

export const saveSettings = (deps: SettingsDeps, settings: Settings): ResultAsync<void, AppError> =>
  deps.plugins.setConfig(SETTINGS_NAME, settings).map(() => applySettings(deps, settings));
