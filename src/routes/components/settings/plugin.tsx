import type { CronJobInfo, FieldInfo, PluginInfo } from "../../../types/shared.ts";
import { FlashMessage } from "../flash.tsx";

type OAuthStatus = {
  connected: boolean;
  expiresAt?: string;
};

type PluginSettingsProps = {
  plugin: PluginInfo;
  config: Record<string, unknown>;
  oauthStatus: OAuthStatus;
  baseUrl: string;
  flash?: string;
  flashMessage?: string;
  customUI?: unknown;
};

export const PluginSettings = ({
  plugin,
  config,
  oauthStatus,
  baseUrl,
  flash,
  flashMessage,
  customUI,
}: PluginSettingsProps) => (
  <div class="settings-screen">
    <h2>{plugin.displayName}</h2>
    {plugin.hasOAuth && (
      <div class="flex-row">
        <span class={`badge ${oauthStatus.connected ? "badge-success" : "badge-warning"}`}>
          {oauthStatus.connected ? "Connected" : "Not connected"}
        </span>
        <a href={`/oauth/${plugin.name}/authorize`} hx-boost="false">
          {oauthStatus.connected ? "Reconnect" : "Connect"}
        </a>
      </div>
    )}

    <FlashMessage flash={flash} message={flashMessage} />

    <form method="post" action={`/dashboard/plugins/${plugin.name}/config`} class="settings-form">
      {plugin.hasOAuth && <CallbackUrlRow plugin={plugin} baseUrl={baseUrl} />}

      {plugin.fields
        .filter((f) => f.type !== "cron" && f.type !== "hidden" && f.type !== "textarea")
        .map((field) => (
          <ConfigField key={field.key} field={field} value={config[field.key]} />
        ))}

      <CronJobsSection plugin={plugin} config={config} />

      {plugin.fields
        .filter((f) => f.type === "textarea")
        .map((field) => (
          <TextareaField key={field.key} field={field} value={config[field.key]} />
        ))}

      <div class="full-width">
        <button type="submit">Save Configuration</button>
      </div>
    </form>

    {customUI}
  </div>
);

type CallbackUrlRowProps = {
  plugin: PluginInfo;
  baseUrl: string;
};

const CallbackUrlRow = ({ plugin, baseUrl }: CallbackUrlRowProps) => {
  const callbackUrl = `${baseUrl}/oauth/${plugin.name}/callback`;
  const inputId = `callback-url-${plugin.name}`;

  return (
    <div class="form-row">
      <label>Callback URL</label>
      <div class="field">
        <input type="text" readonly value={callbackUrl} id={inputId} />
        <button
          type="button"
          class="toggle-btn"
          onclick={`
            const input = document.getElementById('${inputId}');
            const fallbackCopy = () => {
              input.select();
              document.execCommand('copy');
            };
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(input.value).catch(fallbackCopy);
            } else {
              fallbackCopy();
            }
          `}
        >
          Copy
        </button>
      </div>
    </div>
  );
};

type ConfigFieldProps = {
  field: FieldInfo;
  value: unknown;
};

const ConfigField = ({ field, value }: ConfigFieldProps) => (
  <div class="form-row">
    <label>
      {field.key}
      {field.required && " *"}
    </label>
    <div class="field">
      {field.enumValues ? (
        <select name={field.key}>
          {field.enumValues.map((opt) => (
            <option value={opt} selected={value === opt}>
              {opt}
            </option>
          ))}
        </select>
      ) : field.type === "boolean" ? (
        <input type="checkbox" name={field.key} checked={!!value} />
      ) : field.type === "secret" ? (
        <SecretField fieldKey={field.key} value={value as string} />
      ) : field.type === "managed" ? (
        <input type="text" value={(value as string) ?? ""} disabled />
      ) : (
        <input
          type={field.type === "number" ? "number" : "text"}
          name={field.key}
          value={(value as string) ?? ""}
          placeholder={String(field.defaultValue ?? "")}
        />
      )}
      {field.description && <p class="field-description">{field.description}</p>}
    </div>
  </div>
);

const TextareaField = ({ field, value }: ConfigFieldProps) => (
  <fieldset class="textarea-fieldset full-width">
    <legend>{field.key}</legend>
    <textarea name={field.key} rows={10}>
      {(value as string) ?? String(field.defaultValue ?? "")}
    </textarea>
    {field.description && <p class="field-description">{field.description}</p>}
  </fieldset>
);

type SecretFieldProps = {
  fieldKey: string;
  value: string;
};

const SecretField = ({ fieldKey, value }: SecretFieldProps) => {
  const inputId = `secret-${fieldKey}`;
  return (
    <>
      <input
        type="password"
        name={fieldKey}
        value={value ?? ""}
        id={inputId}
        class="secret-input"
      />
      <button
        type="button"
        class="toggle-btn"
        onclick={`
          const input = document.getElementById('${inputId}');
          const isPassword = input.type === 'password';
          input.type = isPassword ? 'text' : 'password';
          this.textContent = isPassword ? 'Hide' : 'Show';
        `}
      >
        Show
      </button>
    </>
  );
};

const CronJobsSection = ({
  plugin,
  config,
}: {
  plugin: PluginInfo;
  config: Record<string, unknown>;
}) => {
  if (!plugin.cronJobs?.length) return null;

  return (
    <div class="cron-jobs-section">
      {plugin.cronJobs.map((job) => (
        <CronJobFieldset key={job.name} pluginName={plugin.name} job={job} config={config} />
      ))}
    </div>
  );
};

type CronJobFieldsetProps = {
  pluginName: string;
  job: CronJobInfo;
  config: Record<string, unknown>;
};

const CronJobFieldset = ({ pluginName, job, config }: CronJobFieldsetProps) => {
  const enabledName = `${job.name}-enabled`;

  return (
    <fieldset class="cron-job-fieldset full-width" disabled={!job.enabled}>
      <legend>
        <label class="cron-enabled-toggle">
          <input
            type="checkbox"
            name={enabledName}
            checked={job.enabled}
            onchange="this.closest('fieldset').disabled = !this.checked"
          />
          {job.name}
        </label>
      </legend>
      <div class="cron-body">
        <label>Schedule</label>
        <div class="field cron-job-field">
          <input
            type="text"
            name={job.scheduleField}
            value={job.schedule}
            placeholder="0 * * * *"
          />
          <CronJobRow pluginName={pluginName} jobName={job.name} />
        </div>

        {job.fields
          .filter((f) => f.type === "textarea")
          .map((field) => (
            <div class="cron-textarea-wrapper" key={field.key}>
              <label>{field.key}</label>
              <div class="field">
                <textarea name={field.key} rows={10}>
                  {(config[field.key] as string) ?? String(field.defaultValue ?? "")}
                </textarea>
              </div>
              {field.description && <p class="field-description">{field.description}</p>}
            </div>
          ))}

        {job.fields
          .filter((f) => f.type !== "textarea")
          .map((field) => (
            <ConfigField key={field.key} field={field} value={config[field.key]} />
          ))}
      </div>
    </fieldset>
  );
};

type CronJobRowProps = {
  pluginName: string;
  jobName: string;
  status?: "success" | "error";
  message?: string;
};

export const CronJobRow = ({ pluginName, jobName, status, message }: CronJobRowProps) => {
  const rowId = `cron-run-${pluginName}-${jobName}`;

  return (
    <div class="cron-run-area" id={rowId}>
      {status === "success" && <span class="badge badge-success">Done</span>}
      {status === "error" && (
        <span class="badge badge-error" title={message}>
          Error
        </span>
      )}
      <button
        type="button"
        class="toggle-btn"
        hx-post={`/dashboard/plugins/${pluginName}/cron/${jobName}/run`}
        hx-target={`#${rowId}`}
        hx-swap="outerHTML"
        hx-indicator={`#${rowId}`}
      >
        Run
      </button>
    </div>
  );
};
