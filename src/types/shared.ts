/**
 * Shared types between frontend and backend
 * These types can be imported by both JSX components and services
 */

// Plugin config types
export type FieldType =
  | "text"
  | "secret"
  | "cron"
  | "number"
  | "boolean"
  | "enum"
  | "managed"
  | "hidden"
  | "textarea";

export type FieldInfo = {
  key: string;
  type: FieldType;
  required: boolean;
  defaultValue?: unknown;
  enumValues?: string[];
  description?: string;
};

export type CronJobInfo = {
  name: string;
  scheduleField: string;
  schedule: string;
  enabled: boolean;
  fields: FieldInfo[];
};

export type PluginInfo = {
  name: string;
  displayName: string;
  hasOAuth: boolean;
  configured: boolean;
  fields: FieldInfo[];
  cronJobs?: CronJobInfo[];
};
