import * as R from "remeda";
import pkg from "../../../../package.json";
import { CronLogState, type CronLogRow, runDetail } from "../../../domains/cron-log/schema.ts";
import type { AppConfig } from "../../../services/config.ts";
import type { DatabaseStats } from "../../../services/database.ts";
import { MODELS } from "../../../services/llm.ts";
import { formatTimestamp } from "../../../utils/date.ts";
import { ClippedText, TextDetail } from "../clipped-text.tsx";
import { FlashMessage } from "../flash.tsx";

export type JobHealth = {
  name: string;
  schedule: string;
  enabled: boolean;
  lastRun?: CronLogRow;
};

type GeneralSettingsProps = {
  config: AppConfig;
  jobs: JobHealth[];
  stats: DatabaseStats;
  flash?: string;
  flashMessage?: string;
};

export const GeneralSettings = ({
  config,
  jobs,
  stats,
  flash,
  flashMessage,
}: GeneralSettingsProps) => (
  <div class="settings-screen">
    <h2>General</h2>
    <FlashMessage flash={flash} message={flashMessage} />

    <form method="post" action="/dashboard/general" class="settings-form">
      <SelectRow
        label="Model"
        name="ANTHROPIC_MODEL"
        value={config.ANTHROPIC_MODEL}
        options={MODELS}
      />
      <SelectRow
        label="Timezone"
        name="TIMEZONE"
        value={config.TIMEZONE}
        options={Intl.supportedValuesOf("timeZone")}
      />
      <div class="full-width">
        <button type="submit">Save</button>
      </div>
    </form>

    <h3>Jobs</h3>
    <table class="data-table">
      <thead>
        <tr>
          <th>Job</th>
          <th>Schedule</th>
          <th>Enabled</th>
          <th>Last run</th>
          <th>Status</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        {jobs.map((job) => (
          <JobRow job={job} timezone={config.TIMEZONE} />
        ))}
      </tbody>
    </table>
    <TextDetail />

    <h3>Database</h3>
    <FactTable
      facts={{
        Size: `${(stats.bytes / 1024 / 1024).toFixed(1)} MB`,
        Memories: stats.memories,
        Messages: stats.messages,
        Metrics: stats.metrics,
        "Cron runs": stats.cronRuns,
      }}
    />

    <h3>About</h3>
    <FactTable facts={{ Version: pkg.version, Environment: config.APP_ENV }} />
  </div>
);

type SelectRowProps = { label: string; name: string; value: string; options: string[] };

const SelectRow = ({ label, name, value, options }: SelectRowProps) => (
  <div class="form-row">
    <label for={name}>{label}</label>
    <div class="field">
      <select id={name} name={name}>
        {R.unique([value, ...options]).map((option) => (
          <option value={option} selected={option === value}>
            {option}
          </option>
        ))}
      </select>
    </div>
  </div>
);

const JobRow = ({ job, timezone }: { job: JobHealth; timezone: string }) => (
  <tr>
    <td>{job.name}</td>
    <td>{job.schedule}</td>
    <td>{job.enabled ? "yes" : "no"}</td>
    <td>{job.lastRun ? formatTimestamp(job.lastRun.createdAt, timezone) : "never"}</td>
    <td>{job.lastRun && (job.lastRun.state === CronLogState.ERROR ? "failed" : "ok")}</td>
    <td class="data-text">{job.lastRun && <ClippedText text={runDetail(job.lastRun)} />}</td>
  </tr>
);

const FactTable = ({ facts }: { facts: Record<string, string | number> }) => (
  <table class="data-table">
    <tbody>
      {Object.entries(facts).map(([name, value]) => (
        <tr>
          <th scope="row">{name}</th>
          <td class="data-text">{value}</td>
        </tr>
      ))}
    </tbody>
  </table>
);
