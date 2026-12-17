import * as R from "remeda";
import type { Outcome } from "../../domains/tools.ts";

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const isCorrected = (outcome: Outcome, laterRounds: Outcome[][]): boolean =>
  laterRounds.some((round) =>
    round.some((o) => o.call.name === outcome.call.name && o.failed === 0),
  );

const countFailures = (rounds: Outcome[][]): number =>
  R.sumBy(
    rounds.flatMap((round, i) =>
      round.filter((o) => o.failed > 0 && !isCorrected(o, rounds.slice(i + 1))),
    ),
    (o) => o.failed,
  );

const countChanged = (rounds: Outcome[][]): number =>
  R.sumBy(rounds.flat(), (o) => (o.kind === "done" ? o.changed : 0));

export const makeFooter = ({
  rounds,
  replied,
  debug,
}: {
  rounds: Outcome[][];
  replied: boolean;
  debug: boolean;
}): string | null => {
  const changed = countChanged(rounds);
  const failed = countFailures(rounds);
  const show = failed > 0 || (!replied && changed > 0) || (debug && (changed > 0 || failed > 0));
  if (!show) return null;
  return [
    changed > 0 ? `${plural(changed, "change")} saved` : null,
    failed > 0 ? `${failed} failed` : null,
  ]
    .filter(R.isNonNullish)
    .join(", ");
};
