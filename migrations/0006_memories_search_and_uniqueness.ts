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
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        text, tags, content='memories', content_rowid='id', tokenize='porter unicode61'
      )
    `.execute(trx);

    await sql`
      CREATE TRIGGER memories_fts_insert
      AFTER INSERT ON memories
      BEGIN
        INSERT INTO memories_fts(rowid, text, tags) VALUES (NEW.id, NEW.text, NEW.tags);
      END
    `.execute(trx);

    await sql`
      CREATE TRIGGER memories_fts_delete
      AFTER DELETE ON memories
      BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, text, tags)
        VALUES ('delete', OLD.id, OLD.text, OLD.tags);
      END
    `.execute(trx);

    // OF text, tags: skip redundant reindexing when only other columns change (memories_last_modified updates every edit)
    await sql`
      CREATE TRIGGER memories_fts_update
      AFTER UPDATE OF text, tags ON memories
      BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, text, tags)
        VALUES ('delete', OLD.id, OLD.text, OLD.tags);
        INSERT INTO memories_fts(rowid, text, tags) VALUES (NEW.id, NEW.text, NEW.tags);
      END
    `.execute(trx);

    await sql`INSERT INTO memories_fts(memories_fts) VALUES ('rebuild')`.execute(trx);

    await sql`
      CREATE UNIQUE INDEX idx_memories_nullable_source_date_text
      ON memories(source IS NULL, ifnull(source, ''), date IS NULL, ifnull(date, ''), text)
      WHERE external_id IS NULL AND (source IS NULL OR date IS NULL)
    `.execute(trx);
  });
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`DROP INDEX IF EXISTS idx_memories_nullable_source_date_text`.execute(trx);
    await sql`DROP TRIGGER IF EXISTS memories_fts_update`.execute(trx);
    await sql`DROP TRIGGER IF EXISTS memories_fts_delete`.execute(trx);
    await sql`DROP TRIGGER IF EXISTS memories_fts_insert`.execute(trx);
    await sql`DROP TABLE IF EXISTS memories_fts`.execute(trx);
  });
}
