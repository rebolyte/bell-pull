import * as R from "@remeda/remeda";

export type Bound<D, F> = { [K in keyof F]: F[K] extends (deps: D) => infer R ? R : never };

export const bindDeps = <D, F extends Record<string, (deps: D) => unknown>>(
  deps: D,
  fns: F,
): Bound<D, F> => R.mapValues(fns, (f) => f(deps)) as Bound<D, F>;
