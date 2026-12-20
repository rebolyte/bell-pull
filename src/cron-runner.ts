import cron from "node-cron";
import type { Container, CronJob, CronJobRunContext, Plugin } from "./types/index.ts";
import { CronLogState } from "./domains/cron-log/schema.ts";

export const scheduleCron = (job: CronJob, container: Container) => {
  const { log, cronLog } = container;

  const schedule = job.schedule ?? "0 0 * * *";

  log.info(`Scheduling cron job`, { name: job.name, schedule });

  cron.getTasks().forEach((task) => {
    if (task.name === job.name) {
      log.info(`Replacing existing task: ${task.name}`);
      task.destroy();
    }
  });

  const task = cron.schedule(
    schedule,
    async () => {
      const ctx: CronJobRunContext = {
        name: job.name,
        schedule,
      };

      const start = performance.now();
      await job.run(container, ctx).match(
        (result) => {
          const durationMs = Math.round(performance.now() - start);
          log.info(`${job.name} job completed successfully`, result ?? {});
          cronLog
            .write({
              jobName: job.name,
              state: CronLogState.OK,
              result: result ? JSON.stringify(result) : null,
              durationMs,
            })
            .match(
              () => {},
              (e) => log.error(`Failed to write cron log`, { error: e }),
            );
        },
        (error) => {
          const durationMs = Math.round(performance.now() - start);
          log.error(`Error running ${job.name} job`, { error });
          cronLog
            .write({
              jobName: job.name,
              state: CronLogState.ERROR,
              error: JSON.stringify(error),
              durationMs,
            })
            .match(
              () => {},
              (e) => log.error(`Failed to write cron log`, { error: e }),
            );
        },
      );
    },
    {
      name: job.name,
      timezone: container.config.TIMEZONE,
    },
  );

  // console.log(`Task: ${JSON.stringify(task, null, 2)}`);
  return task;
};

export const resolveCronJobs = (
  // oxlint-disable-next-line typescript/no-explicit-any
  { cronJobs = [] }: Plugin<any>,
  config: Record<string, unknown>,
) =>
  (typeof cronJobs === "function" ? cronJobs(config) : cronJobs).map((job) => ({
    ...job,
    enabled: config[`${job.name}-enabled`] !== false,
  }));

export const registerPluginCrons = async (
  // oxlint-disable-next-line typescript/no-explicit-any
  plugin: Plugin<any>,
  container: Container,
) => {
  const { log } = container;

  container.log.info(`Registering cron jobs for plugin`, { name: plugin.name });
  const result = await container.plugins.getConfig<Record<string, unknown>>(plugin.name);
  if (result.isErr()) {
    log.error("Failed to read cron settings", { plugin: plugin.name, error: result.error });
    return;
  }
  const config = result.value?.config ?? {};

  const destroyTask = (name: string) => {
    cron.getTasks().forEach((task) => {
      if (task.name === name) {
        log.info(`Destroying disabled cron task: ${task.name}`);
        task.destroy();
      }
    });
  };

  resolveCronJobs(plugin, config).forEach((job) => {
    if (!job.enabled) {
      destroyTask(job.name);
      return;
    }
    const scheduleKey = `${job.name}-schedule`;
    if (!(scheduleKey in config)) {
      log.warn(`cron: no "${scheduleKey}" in config, using fallback "${job.schedule}"`, {
        job: job.name,
      });
    }
    scheduleCron(job, container);
  });
};
