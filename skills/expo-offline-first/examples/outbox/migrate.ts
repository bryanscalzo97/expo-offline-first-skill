/**
 * Outbox schema migrations. Pure SQL strings so they can be checked without expo-sqlite.
 *
 * v1 shipped a table and then set `PRAGMA user_version` without altering anything. v2 adds
 * the nullable columns a conflict-aware job needs. Jobs that are creates, uploads, or other
 * one-shot writes leave them null.
 *
 * The plan is safe to repeat until `user_version` reaches 2: columns that already exist are
 * not added again. A crash between an ALTER and the PRAGMA just runs the plan on the next launch.
 */
export const SCHEMA_VERSION = 2;

/** The schema this skill originally shipped. Tests upgrade a database created from it. */
export const OUTBOX_SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','failed','done')),
  payload TEXT NOT NULL,
  attachment TEXT,
  response TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  next_attempt_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_status_created ON outbox (status, created_at);
`;

/**
 * Fresh databases are created at v2. `idempotency_key` stays nullable in SQL because v1
 * upgrades cannot ADD a NOT NULL column without a default; the app always writes it.
 * `id` is the stable row id (and the attachment file name). `idempotency_key` is the header.
 * They start equal. A version-conflict rebase changes the key and leaves `id` in place.
 */
export const OUTBOX_SCHEMA_V2_SQL = `
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','failed','done')),
  payload TEXT NOT NULL,
  attachment TEXT,
  response TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  next_attempt_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  base_version INTEGER,
  idempotency_key TEXT,
  conflict_record TEXT
);
CREATE INDEX IF NOT EXISTS outbox_status_created ON outbox (status, created_at);
CREATE INDEX IF NOT EXISTS outbox_entity ON outbox (entity_type, entity_id);
PRAGMA user_version = ${SCHEMA_VERSION};
`;

const V2_COLUMNS: readonly (readonly [name: string, sql: string])[] = [
  ["entity_type", "ALTER TABLE outbox ADD COLUMN entity_type TEXT"],
  ["entity_id", "ALTER TABLE outbox ADD COLUMN entity_id TEXT"],
  ["base_version", "ALTER TABLE outbox ADD COLUMN base_version INTEGER"],
  ["idempotency_key", "ALTER TABLE outbox ADD COLUMN idempotency_key TEXT"],
  ["conflict_record", "ALTER TABLE outbox ADD COLUMN conflict_record TEXT"],
];

/**
 * Statements that take a database from `fromVersion` to v2. `existingColumns` comes from
 * `PRAGMA table_info(outbox)`. Empty when the database is already at v2.
 */
export function migrationPlan(fromVersion: number, existingColumns: readonly string[]): string[] {
  if (fromVersion >= SCHEMA_VERSION) return [];
  const have = new Set(existingColumns);
  const statements: string[] = [];
  for (const [name, sql] of V2_COLUMNS) {
    if (!have.has(name)) statements.push(sql);
  }
  statements.push("UPDATE outbox SET idempotency_key = id WHERE idempotency_key IS NULL");
  statements.push("CREATE INDEX IF NOT EXISTS outbox_entity ON outbox (entity_type, entity_id)");
  statements.push(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return statements;
}
