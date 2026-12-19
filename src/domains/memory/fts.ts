import * as R from "remeda";

export const toFtsQuery = (query: string): string | null =>
  R.pipe(
    query.split(/[^\p{L}\p{N}]+/u),
    R.filter((t) => [...t].length > 1),
    R.map((t) => `"${t}"`),
    (tokens) => (R.isEmpty(tokens) ? null : tokens.join(" OR ")),
  );
