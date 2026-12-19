import type { Hono } from "hono";
import type { Container, HonoEnv } from "../../src/types/index.ts";
import type { plugins as registry } from "../../src/plugins/registry.ts";
import { decodeEntities, parseForm, submission, type Control } from "./html-form.ts";

export type FormChanges = Record<string, string | number | boolean>;

export const applyChanges = (controls: Control[], changes: FormChanges): Control[] => {
  for (const name of Object.keys(changes)) {
    const matching = controls.filter((c) => c.name === name);
    if (!matching.length) throw new Error(`The settings form has no field "${name}"`);
    if (matching.every((c) => c.disabled))
      throw new Error(`Field "${name}" is disabled in the settings form`);
  }
  return controls.map((control) => {
    if (!(control.name in changes)) return control;
    const value = changes[control.name];
    if (control.kind === "checkbox") {
      if (typeof value !== "boolean")
        throw new Error(`Field "${control.name}" is a checkbox, give true or false`);
      return { ...control, checked: value };
    }
    return { ...control, value: String(value) };
  });
};

type Env = { admin: Hono<HonoEnv>; container: Container; plugins: typeof registry };

export const makeDashboard = ({ admin, container, plugins }: Env) => {
  const page = (name: string) => `/dashboard/plugins/${name}`;

  const jobOwner = async (job: string): Promise<string> => {
    for (const plugin of plugins) {
      const stored = (
        await container.plugins.getConfig<Record<string, unknown>>(plugin.name)
      )._unsafeUnwrap();
      const config = stored?.config ?? {};
      const jobs =
        typeof plugin.cronJobs === "function" ? plugin.cronJobs(config) : (plugin.cronJobs ?? []);
      if (jobs.some((j) => j.name === job)) return plugin.name;
    }
    throw new Error(`No plugin has a cron job named "${job}"`);
  };

  return {
    save: async (name: string, changes: FormChanges): Promise<void> => {
      const loaded = await admin.request(page(name));
      if (loaded.status !== 200)
        throw new Error(`Could not load the ${name} settings page: ${loaded.status}`);
      const controls = applyChanges(await parseForm(await loaded.text()), changes);

      const response = await admin.request(`${page(name)}/config`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(submission(controls)),
      });
      const location = new URL(response.headers.get("location") ?? "/", "http://dashboard");
      if (response.status !== 302 || location.searchParams.get("flash") !== "saved") {
        const message = location.searchParams.get("message") ?? `status ${response.status}`;
        throw new Error(`Saving ${name} settings failed: ${message}`);
      }
    },

    settings: async (name: string): Promise<Record<string, unknown> | null> => {
      const stored = (
        await container.plugins.getConfig<Record<string, unknown>>(name)
      )._unsafeUnwrap();
      return stored?.config ?? null;
    },

    runJobRoute: async (job: string): Promise<string[]> => {
      const owner = await jobOwner(job);
      const response = await admin.request(`${page(owner)}/cron/${job}/run`, { method: "POST" });
      const html = await response.text();
      const failed = html.match(/badge-error" title="([^"]*)"/);
      if (response.status !== 200) return [`running ${job} returned status ${response.status}`];
      return failed ? [`running ${job} failed: ${decodeEntities(failed[1])}`] : [];
    },
  };
};
