/* oxlint-disable typescript/no-explicit-any */

import { Kysely, sql } from "kysely";

const hasTagInstructions = sql`
  plugin_name = 'telegram'
  AND json_valid(config)
  AND json_type(config, '$.systemPrompt') = 'text'
  AND (
    instr(json_extract(config, '$.systemPrompt'), '<createMemories>') > 0
    OR instr(json_extract(config, '$.systemPrompt'), '<editMemories>') > 0
    OR instr(json_extract(config, '$.systemPrompt'), '<deleteMemories>') > 0
    OR instr(json_extract(config, '$.systemPrompt'), '<recordMetrics>') > 0
    OR instr(json_extract(config, '$.systemPrompt'), '<deleteMetrics>') > 0
  )
`;

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`
      INSERT INTO archive (table_name, record_id, data)
      SELECT 'plugin_configs', CAST(id AS TEXT),
        json_object('systemPrompt', json_extract(config, '$.systemPrompt'))
      FROM plugin_configs
      WHERE ${hasTagInstructions}
    `.execute(trx);

    await sql`
      UPDATE plugin_configs
      SET config = json_remove(config, '$.systemPrompt')
      WHERE ${hasTagInstructions}
    `.execute(trx);
  });
}

export async function down(_db: Kysely<any>): Promise<void> {}
