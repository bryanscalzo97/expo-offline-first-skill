/**
 * Durable outbox storage: its own SQLite file (outbox.db), attachments as files under
 * Documents/outbox/, never base64 blobs in the database and never in the cache directory
 * (the OS may purge Caches/tmp at any time).
 *
 * v2 columns (`entity_type`, `entity_id`, `base_version`, `idempotency_key`, `conflict_record`)
 * are nullable. Creates and other one-shot jobs leave the entity columns null. See migrate.ts.
 */
import { Directory, File, Paths } from "expo-file-system";
import * as SQLite from "expo-sqlite";
import { migrationPlan, OUTBOX_SCHEMA_V2_SQL, SCHEMA_VERSION } from "./migrate";
import type { OutboxErrorCode, OutboxJobState, OutboxStatus } from "./state";

export interface OutboxJob<P = unknown> extends OutboxJobState {
  /**
   * Stable client UUID. Also the attachment file name. Starts equal to `idempotencyKey`;
   * a version-conflict rebase rotates the key and leaves this id in place so the file path
   * does not change.
   */
  id: string;
  /** Header value. Transient retries reuse it. A rebase after `version_conflict` replaces it. */
  idempotencyKey: string;
  /** What to do with it, e.g. "create-post", "update-note". Routes to a sender. */
  kind: string;
  /** JSON-serializable request body (without the file bytes). */
  payload: P;
  /** Path relative to Documents (e.g. "outbox/<id>.jpg"), or null if there is no file. */
  attachment: string | null;
  /**
   * Server response saved as soon as it arrives, before applying it locally. If the app
   * dies or the local save fails, the next run reuses it instead of calling the server again.
   * Never store a `version_conflict` body here: recovery would treat it as a success.
   */
  response: unknown | null;
  /** Table name for the conflict policy. Null for creates and other one-shot jobs. */
  entityType: string | null;
  /** Server id of the row. Null until the server has assigned one. */
  entityId: string | null;
  /** `version` this write was based on. Sent as `If-Match`. */
  baseVersion: number | null;
  /** Server row from a `version_conflict`, kept while the job waits on the user. */
  conflictRecord: unknown | null;
}

type Row = {
  id: string;
  idempotency_key: string | null;
  kind: string;
  status: OutboxStatus;
  payload: string;
  attachment: string | null;
  response: string | null;
  attempts: number;
  last_error_code: string | null;
  next_attempt_at: number | null;
  created_at: number;
  updated_at: number;
  entity_type: string | null;
  entity_id: string | null;
  base_version: number | null;
  conflict_record: string | null;
};

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

function getDb(): Promise<SQLite.SQLiteDatabase> {
  dbPromise ??= SQLite.openDatabaseAsync("outbox.db").then(async (db) => {
    await db.execAsync("PRAGMA journal_mode = WAL;");
    const versionRow = await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version");
    const version = versionRow?.user_version ?? 0;
    const existing = await db.getFirstAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'outbox'",
    );
    if (!existing) {
      await db.execAsync(OUTBOX_SCHEMA_V2_SQL);
      return db;
    }
    if (version < SCHEMA_VERSION) {
      const columns = await db.getAllAsync<{ name: string }>("PRAGMA table_info(outbox)");
      for (const sql of migrationPlan(
        version,
        columns.map((column) => column.name),
      )) {
        await db.execAsync(sql);
      }
    }
    return db;
  });
  return dbPromise;
}

function fromRow(row: Row): OutboxJob {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key || row.id,
    kind: row.kind,
    status: row.status,
    payload: JSON.parse(row.payload) as unknown,
    attachment: row.attachment,
    response: row.response ? (JSON.parse(row.response) as unknown) : null,
    attempts: row.attempts,
    lastErrorCode: (row.last_error_code as OutboxErrorCode | null) ?? null,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    entityType: row.entity_type,
    entityId: row.entity_id,
    baseVersion: row.base_version,
    conflictRecord: row.conflict_record ? (JSON.parse(row.conflict_record) as unknown) : null,
  };
}

function storedJson(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value);
}

/** Jobs still visible to the user (everything but done), oldest first. */
export async function listJobs(): Promise<OutboxJob[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<Row>("SELECT * FROM outbox WHERE status != 'done' ORDER BY created_at ASC");
  return rows.map(fromRow);
}

export async function insertJob(job: OutboxJob): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO outbox
      (id, idempotency_key, kind, status, payload, attachment, response, attempts, last_error_code,
       next_attempt_at, created_at, updated_at, entity_type, entity_id, base_version, conflict_record)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      job.id,
      job.idempotencyKey,
      job.kind,
      job.status,
      JSON.stringify(job.payload),
      job.attachment,
      storedJson(job.response),
      job.attempts,
      job.lastErrorCode,
      job.nextAttemptAt,
      job.createdAt,
      job.updatedAt,
      job.entityType,
      job.entityId,
      job.baseVersion,
      storedJson(job.conflictRecord),
    ],
  );
}

/** Writes every mutable column. Status-only changes and rebases both go through here. */
export async function saveJob(job: OutboxJob): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE outbox SET
      idempotency_key = ?, kind = ?, status = ?, payload = ?, attachment = ?, response = ?,
      attempts = ?, last_error_code = ?, next_attempt_at = ?, updated_at = ?,
      entity_type = ?, entity_id = ?, base_version = ?, conflict_record = ?
     WHERE id = ?`,
    [
      job.idempotencyKey,
      job.kind,
      job.status,
      JSON.stringify(job.payload),
      job.attachment,
      storedJson(job.response),
      job.attempts,
      job.lastErrorCode,
      job.nextAttemptAt,
      job.updatedAt,
      job.entityType,
      job.entityId,
      job.baseVersion,
      storedJson(job.conflictRecord),
      job.id,
    ],
  );
}

/** Store the server's answer before doing anything else with it. */
export async function saveResponse(id: string, response: unknown): Promise<void> {
  const db = await getDb();
  await db.runAsync("UPDATE outbox SET response = ? WHERE id = ?", [JSON.stringify(response), id]);
}

export async function deleteJob(job: Pick<OutboxJob, "id" | "attachment">): Promise<void> {
  const db = await getDb();
  await db.runAsync("DELETE FROM outbox WHERE id = ?", [job.id]);
  if (job.attachment) deleteFile(job.attachment);
}

/** Cleanup at startup: rows marked done (app killed right after finishing) and orphan files. */
export async function purge(): Promise<void> {
  const db = await getDb();
  const done = await db.getAllAsync<Pick<Row, "id" | "attachment">>(
    "SELECT id, attachment FROM outbox WHERE status = 'done'",
  );
  for (const row of done) await deleteJob(row);

  const dir = new Directory(Paths.document, OUTBOX_DIR);
  if (!dir.exists) return;
  const live = new Set(
    (await db.getAllAsync<{ attachment: string }>("SELECT attachment FROM outbox WHERE attachment IS NOT NULL")).map(
      (row) => row.attachment,
    ),
  );
  for (const entry of dir.list()) {
    if (entry instanceof File && !live.has(`${OUTBOX_DIR}/${entry.name}`)) {
      try {
        entry.delete();
      } catch {
        // Best effort.
      }
    }
  }
}

// ── Attachments ──────────────────────────────────────────────────────────────

const OUTBOX_DIR = "outbox";

/**
 * Copies a picked file (camera, image picker, document picker: usually in Caches) into
 * Documents/outbox/<id>.<ext>. Returns the path relative to Documents: absolute paths
 * change between installs/updates on iOS, so never store them.
 */
export function copyAttachment(id: string, sourceUri: string): string {
  const dir = new Directory(Paths.document, OUTBOX_DIR);
  if (!dir.exists) dir.create({ intermediates: true });
  const source = new File(sourceUri);
  const extension = source.extension || ".bin"; // includes the dot, e.g. ".jpg"
  const relative = `${OUTBOX_DIR}/${id}${extension}`;
  const destination = new File(Paths.document, relative);
  if (destination.exists) destination.delete();
  source.copy(destination);
  return relative;
}

/** A File for upload (FormData / fetch body), or null if it is gone. */
export function attachmentFile(relative: string): File | null {
  const file = new File(Paths.document, relative);
  return file.exists ? file : null;
}

export function attachmentUri(relative: string): string {
  return new File(Paths.document, relative).uri;
}

export function deleteAttachment(relative: string): void {
  deleteFile(relative);
}

function deleteFile(relative: string): void {
  try {
    const file = new File(Paths.document, relative);
    if (file.exists) file.delete();
  } catch {
    // Best effort: a leftover file is removed by the next purge().
  }
}
