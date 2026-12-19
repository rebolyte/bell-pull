import type { Hono } from "hono";
import type { plugins as registry } from "../../src/plugins/registry.ts";
import type { Container, HonoEnv } from "../../src/types/index.ts";
import { parseForm, submission, type Control } from "./html-form.ts";

export type FormChanges = Record<string, string | number | boolean>;

const applyChanges = (controls: Control[], changes: FormChanges): Control[] => {
  for (const name of Object.keys(changes)) {
    const named = controls.filter((c) => c.name === name);
    if (!named.length) throw new Error(`The settings form has no field "${name}"`);
    if (named.every((c) => c.disabled))
      throw new Error(`Field "${name}" is disabled in the settings form`);
  }
  return controls.map((control) => {
    const value = changes[control.name];
    if (value === undefined) return control;
    if (control.kind !== "checkbox") return { ...control, value: String(value) };
    if (typeof value !== "boolean")
      throw new Error(`Field "${control.name}" is a checkbox, give true or false`);
    return { ...control, checked: value };
  });
};

type Env = { admin: Hono<HonoEnv>; container: Container; plugins: typeof registry };

export const makeDashboard = ({ admin, container, plugins }: Env) => {
  const page = (plugin: string) => `/dashboard/plugins/${plugin}`;

  const storedConfig = async (plugin: string) =>
    (await container.plugins.getConfig<Record<string, unknown>>(plugin))._unsafeUnwrap()?.config ??
    null;

  const owner = async (job: string) => {
    for (const plugin of plugins) {
      const config = (await storedConfig(plugin.name)) ?? {};
      const jobs =
        typeof plugin.cronJobs === "function" ? plugin.cronJobs(config) : (plugin.cronJobs ?? []);
      if (jobs.some((j) => j.name === job)) return plugin.name;
    }
    throw new Error(`No plugin has a cron job named "${job}"`);
  };

  return {
    settings: (plugin: string) => storedConfig(plugin),

    save: async (plugin: string, changes: FormChanges): Promise<void> => {
      const loaded = await admin.request(page(plugin));
      if (loaded.status !== 200)
        throw new Error(`Could not load the ${plugin} settings page: ${loaded.status}`);
      const controls = applyChanges(await parseForm(await loaded.text()), changes);

      const response = await admin.request(`${page(plugin)}/config`, {
        method: "POST",
        body: new URLSearchParams(submission(controls)),
      });
      const query = new URL(response.headers.get("location") ?? "/", "http://dashboard")
        .searchParams;
      if (response.status !== 302 || query.get("flash") !== "saved") {
        throw new Error(
          `Saving ${plugin} settings failed: ${query.get("message") ?? response.status}`,
        );
      }
    },

    runJob: async (job: string): Promise<string[]> => {
      const response = await admin.request(`${page(await owner(job))}/cron/${job}/run`, {
        method: "POST",
      });
      const error = (await response.text()).match(/badge-error" title="([^"]*)"/);
      return response.status !== 200 || error
        ? [`running ${job} failed: ${error?.[1] ?? response.status}`]
        : [];
    },
  };
};
