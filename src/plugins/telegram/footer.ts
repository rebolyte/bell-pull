import * as R from "remeda";
import type { Changes } from "./tools/define.ts";

export const makeFooter = ({ saved, failed }: Changes, showSaved: boolean): string | undefined => {
  if (!failed && !(saved && showSaved)) return undefined;
  return [
    saved > 0 ? `${saved} change${saved === 1 ? "" : "s"} saved` : null,
    failed > 0 ? `${failed} failed` : null,
  ]
    .filter(R.isNonNullish)
    .join(", ");
};
