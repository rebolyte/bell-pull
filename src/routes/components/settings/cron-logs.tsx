import { CronLogState, type CronLogRow, runDetail } from "../../../domains/cron-log/schema.ts";
import { formatTimestamp } from "../../../utils/date.ts";
import type { Page } from "../../../utils/page.ts";
import { ClippedText, TextDetail } from "../clipped-text.tsx";
import { Pager } from "../pager.tsx";

type CronLogsListProps = {
  runs: Page<CronLogRow>;
  timezone: string;
};

export const CronLogsList = ({ runs, timezone }: CronLogsListProps) => (
  <>
    <table class="data-table">
      <thead>
        <tr>
          <th>Finished</th>
          <th>Job</th>
          <th>Status</th>
          <th>Duration</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        {runs.items.map((run) => (
          <tr>
            <td>{formatTimestamp(run.createdAt, timezone)}</td>
            <td>{run.jobName}</td>
            <td>{run.state === CronLogState.ERROR ? "failed" : "ok"}</td>
            <td>{run.durationMs}ms</td>
            <td class="data-text">
              <ClippedText text={runDetail(run)} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    <TextDetail />
    <Pager page={runs.page} totalPages={runs.totalPages} />
  </>
);
