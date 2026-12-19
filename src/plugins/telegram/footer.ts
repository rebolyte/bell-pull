import * as R from "remeda";
import type { Writes } from "./tools/define.ts";

export const makeFooter = ({ changed, failed }: Writes, showSaved: boolean): string | undefined => {
  if (!failed && !(changed && showSaved)) return undefined;
  return [
    changed > 0 ? `${changed} change${changed === 1 ? "" : "s"} saved` : null,
    failed > 0 ? `${failed} failed` : null,
  ]
    .filter(R.isNonNullish)
    .join(", ");
};
