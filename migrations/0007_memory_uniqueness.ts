import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const duplicates = await sql<{ ids: string }>`
      SELECT group_concat(id ORDER BY id) AS ids
      FROM memories
      WHERE external_id IS NULL
      GROUP BY source, date, text
      HAVING count(*) > 1
    `.execute(trx);
    if (duplicates.rows.length > 0) {
      const groups = duplicates.rows.map((row) => row.ids).join(" / ");
      throw new Error(`Resolve duplicate memory IDs before migrating: ${groups}`);
    }

    await sql`
      CREATE UNIQUE INDEX idx_memories_nullable_source_date_text
      ON memories(source IS NULL, ifnull(source, ''), date IS NULL, ifnull(date, ''), text)
      WHERE external_id IS NULL AND (source IS NULL OR date IS NULL)
    `.execute(trx);
  });
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex("idx_memories_nullable_source_date_text").execute();
}
