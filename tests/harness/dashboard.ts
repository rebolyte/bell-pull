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
  const origin = { origin: "http://localhost" };
  const req = (path: string, init: RequestInit = {}) =>
    admin.request(path, { ...init, headers: { ...origin, ...init.headers } });

  const page = (plugin: string) => `/dashboard/plugins/${plugin}`;

  const view = async (path: string) => (await req(`/dashboard/${path}`)).text();

  const submit = async (formPage: string, action: string, changes: FormChanges) => {
    const html = await (await req(formPage)).text();
    const controls = applyChanges(await parseForm(html), changes);
    const res = await req(action, {
      method: "POST",
      body: new URLSearchParams(submission(controls)),
    });
    return new URL(res.headers.get("location") ?? "/", "http://x").searchParams.get("flash");
  };

  return {
    view,

    deletableMemories: async () =>
      [...(await view("memories")).matchAll(/hx-delete="([^"]*)"/g)].map((m) => m[1]),

    deleteMemory: (id: number) => req(`/dashboard/memories/${id}`, { method: "DELETE" }),

    save: (plugin: string, changes: FormChanges) =>
      submit(page(plugin), `${page(plugin)}/config`, changes),

    saveGeneral: (changes: FormChanges) =>
      submit("/dashboard/general", "/dashboard/general", changes),

    runJob: async (plugin: string, job: string) => {
      const res = await req(`${page(plugin)}/cron/${job}/run`, { method: "POST" });
      return (await res.text()).match(/badge-error" title="([^"]*)"/)?.[1] ?? null;
    },
  };
};
