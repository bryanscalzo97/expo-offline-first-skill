/** Runs with `bun test` against bun:sqlite. No Expo runtime. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { OUTBOX_SCHEMA_V1_SQL, OUTBOX_SCHEMA_V2_SQL, SCHEMA_VERSION, migrationPlan } from "./migrate";

function columnNames(db: Database): string[] {
  return db
    .query("PRAGMA table_info(outbox)")
    .all()
    .map((column) => (column as { name: string }).name);
}

function userVersion(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

function applyPlan(db: Database, fromVersion: number): void {
  for (const sql of migrationPlan(fromVersion, columnNames(db))) db.exec(sql);
}

describe("outbox schema v2", () => {
  test("a fresh database is created at v2", () => {
    const db = new Database(":memory:");
    db.exec(OUTBOX_SCHEMA_V2_SQL);
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(columnNames(db)).toEqual([
      "id",
      "kind",
      "status",
      "payload",
      "attachment",
      "response",
      "attempts",
      "last_error_code",
      "next_attempt_at",
      "created_at",
      "updated_at",
      "entity_type",
      "entity_id",
      "base_version",
      "idempotency_key",
      "conflict_record",
    ]);
    const indexes = db.query("PRAGMA index_list(outbox)").all() as { name: string }[];
    const names = indexes.map((index) => index.name);
    expect(names).toContain("outbox_entity");
    expect(names).toContain("outbox_status_created");
  });

  test("a v1 database gains the columns and keeps its rows", () => {
    const db = new Database(":memory:");
    db.exec(OUTBOX_SCHEMA_V1_SQL);
    db.exec("PRAGMA user_version = 1");
    db.exec(
      `INSERT INTO outbox
        (id, kind, status, payload, attachment, response, attempts, last_error_code, next_attempt_at, created_at, updated_at)
        VALUES ('job-1', 'create-post', 'pending', '{"title":"hi"}', NULL, NULL, 0, NULL, NULL, 10, 10)`,
    );

    expect(migrationPlan(1, columnNames(db)).some((sql) => sql.startsWith("ALTER TABLE"))).toBe(true);
    applyPlan(db, 1);

    expect(userVersion(db)).toBe(2);
    const row = db.query("SELECT id, kind, payload, attempts, idempotency_key, entity_type, base_version FROM outbox").get() as {
      id: string;
      kind: string;
      payload: string;
      attempts: number;
      idempotency_key: string;
      entity_type: string | null;
      base_version: number | null;
    };
    expect(row).toMatchObject({
      id: "job-1",
      kind: "create-post",
      payload: '{"title":"hi"}',
      attempts: 0,
      idempotency_key: "job-1",
      entity_type: null,
      base_version: null,
    });
  });

  test("the plan does not ADD a column that is already there", () => {
    const db = new Database(":memory:");
    db.exec(OUTBOX_SCHEMA_V1_SQL);
    db.exec("ALTER TABLE outbox ADD COLUMN entity_type TEXT");
    const plan = migrationPlan(1, columnNames(db));
    expect(plan.some((sql) => sql.includes("entity_type TEXT"))).toBe(false);
    expect(plan.some((sql) => sql.includes("ADD COLUMN entity_id"))).toBe(true);
    expect(plan.at(-1)).toBe("PRAGMA user_version = 2");
    for (const sql of plan) db.exec(sql);
    expect(userVersion(db)).toBe(2);
  });

  test("a database already at v2 has nothing to run", () => {
    expect(migrationPlan(2, ["id", "entity_type"])).toEqual([]);
  });
});
