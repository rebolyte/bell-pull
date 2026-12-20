import type { Hono } from "hono";
import type { HonoEnv } from "../../src/types/index.ts";
import { parseForm, submission, type Control } from "./html-form.ts";

export type FormChanges = Record<string, string | number | boolean>;

const applyChanges = (controls: Control[], changes: FormChanges): Control[] => {
  for (const name of Object.keys(changes)) {
    const named = controls.filter((c) => c.name === name);
    if (!named.length) throw new Error(`The settings form has no field "${name}"`);
    if (named.every((c) => c.disabled)) throw new Error(`Field "${name}" is disabled`);
  }
  return controls.map((control) => {
    const value = changes[control.name];
    if (value === undefined) return control;
    return control.kind === "checkbox"
      ? { ...control, checked: value === true }
      : { ...control, value: String(value) };
  });
};

export const makeDashboard = (admin: Hono<HonoEnv>) => {
  const page = (plugin: string) => `/dashboard/plugins/${plugin}`;

  const view = async (path: string) => (await admin.request(`/dashboard/${path}`)).text();

  return {
    view,

    deletableMemories: async () =>
      [...(await view("memories")).matchAll(/hx-delete="([^"]*)"/g)].map((m) => m[1]),

    deleteMemory: (id: number) => admin.request(`/dashboard/memories/${id}`, { method: "DELETE" }),

    save: async (plugin: string, changes: FormChanges) => {
      const html = await (await admin.request(page(plugin))).text();
      const controls = applyChanges(await parseForm(html), changes);
      const res = await admin.request(`${page(plugin)}/config`, {
        method: "POST",
        body: new URLSearchParams(submission(controls)),
      });
      return new URL(res.headers.get("location") ?? "/", "http://x").searchParams.get("flash");
    },

    runJob: async (plugin: string, job: string) => {
      const res = await admin.request(`${page(plugin)}/cron/${job}/run`, { method: "POST" });
      return (await res.text()).match(/badge-error" title="([^"]*)"/)?.[1] ?? null;
    },
  };
};
