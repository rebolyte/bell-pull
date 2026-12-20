/* oxlint-disable typescript/no-explicit-any */

import { type Kysely, sql } from "kysely";
import { isEncrypted, makeSecretsCodec } from "../src/services/secrets.ts";

const SECRET_KEYS = new Set(["apiKey", "clientSecret", "accessToken", "refreshToken"]);

type Row = { id: number; config: string };
type Settings = Record<string, unknown>;

const secretValues = (config: Settings) =>
  Object.entries(config).filter(
    (entry): entry is [string, string] => SECRET_KEYS.has(entry[0]) && typeof entry[1] === "string",
  );

const needsWork = (config: Settings, direction: "up" | "down") =>
  secretValues(config).some(([, v]) => (direction === "up" ? !isEncrypted(v) : isEncrypted(v)));

const rewrite = async (db: Kysely<any>, direction: "up" | "down") => {
  const { rows } = await sql<Row>`SELECT id, config FROM plugin_configs`.execute(db);
  const pending = rows
    .map((row) => ({ id: row.id, config: JSON.parse(row.config) as Settings }))
    .filter((row) => needsWork(row.config, direction));
  if (!pending.length) return;

  const keyB64 = process.env.SECRETS_KEY;
  if (!keyB64) throw new Error("SECRETS_KEY required to migrate plugin secrets");
  const codec = makeSecretsCodec(keyB64, SECRET_KEYS);
  const convert = direction === "up" ? codec.encryptConfig : codec.decryptConfig;

  const updates = await Promise.all(
    pending.map(async ({ id, config }) => {
      const result = await convert(config);
      if (result.isErr()) throw new Error(`plugin_configs ${id}: ${result.error.message}`);
      return { id, config: JSON.stringify(result.value) };
    }),
  );

  await db.transaction().execute(async (trx) => {
    for (const { id, config } of updates) {
      await sql`UPDATE plugin_configs SET config = ${config} WHERE id = ${id}`.execute(trx);
    }
  });
};

export async function up(db: Kysely<any>): Promise<void> {
  await rewrite(db, "up");
}

export async function down(db: Kysely<any>): Promise<void> {
  await rewrite(db, "down");
}
