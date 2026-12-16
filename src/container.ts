import type { Container, Services } from "./types/index.ts";
import { makeMessagesDomain } from "./domains/messages/index.ts";
import { makeMemoryDomain } from "./domains/memory/index.ts";
import { makeMetricsDomain } from "./domains/metrics/index.ts";
import { makePluginsDomain } from "./domains/plugins/index.ts";
import { makeCronLogDomain } from "./domains/cron-log/index.ts";
import { createDatabase } from "./services/database.ts";
import { makeLogger } from "./services/logger.ts";
import { type AppConfig, createConfig } from "./services/config.ts";
import { makeLlmService } from "./services/llm.ts";

export const bootstrap = (svcs: Services): Container => {
  // no cast: the return type checks every domain is present, and const ordering
  // means a domain can only depend on domains built before it (no cycles)

  // we could also just pass entire ctx god object down but this is explicit
  // and domains can't accidentally reference dependencies at runtime
  const { config, db, log } = svcs;

  // order matters here if domains reference each other
  const plugins = makePluginsDomain({ db, log });
  const messages = makeMessagesDomain({ config, db, log });
  const memory = makeMemoryDomain({ config, db, log });
  const metrics = makeMetricsDomain({ db, log });
  const cronLog = makeCronLogDomain({ db, log });

  return { ...svcs, messages, memory, metrics, plugins, cronLog };
};

export const makeContainer = async (
  overrides?: Omit<Partial<Services>, "config"> & { config?: Partial<AppConfig> },
) => {
  const config = createConfig(overrides?.config);
  const log = overrides?.log ?? await makeLogger(config);

  const svcs: Services = {
    config,
    db: overrides?.db ?? createDatabase(config.DATABASE_PATH),
    log,
    llm: overrides?.llm ?? makeLlmService(config, log),
  };

  return bootstrap(svcs);
};
