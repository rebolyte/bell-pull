import { DateTime } from "luxon";

export const formatTimestamp = (utcTimestamp: string, timezone: string): string =>
  DateTime.fromSQL(utcTimestamp, { zone: "utc" }).setZone(timezone).toFormat("yyyy-MM-dd HH:mm");
