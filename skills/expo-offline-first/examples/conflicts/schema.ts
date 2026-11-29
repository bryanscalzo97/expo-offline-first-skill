/**
 * Rows that more than one device can update or delete carry three sync columns.
 * Copy them onto the server table and onto the cached row. They are not outbox columns.
 *
 * Prefer `version` over `updated_at` when deciding which write is newer. `version` is a
 * server-assigned integer, incremented on every accepted write. A queued edit is one
 * generation past the `baseVersion` it read, so two offline edits of the same row tie and
 * `updated_at` breaks the tie. Device clocks skew, so a timestamp-only order can resurrect
 * an older edit. Fall back to `updated_at` only on that tie.
 *
 * `deleted_at` is a tombstone. A hard delete hides the row, so the other device either
 * recreates it or gets a 404 for a queued edit. Keep the tombstone at least as long as
 * the longest offline window you support, then purge it.
 */
export const ENTITY_SYNC_COLUMNS_SQL = `
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  version INTEGER NOT NULL
`;

export interface SyncRecord {
  id?: string;
  /** Server-assigned counter. Absent on a local edit that has not bumped it. */
  version?: number | null;
  /** Epoch milliseconds or an ISO-8601 string. Tie-break only. */
  updated_at?: number | string | null;
  /** Set when the row is a tombstone. */
  deleted_at?: number | string | null;
  [key: string]: unknown;
}

/** Whole-record policy for two live edits. Default is last-write-wins by version. */
export type EditPolicy = "lww" | "server-wins" | "merge" | "ask-user";

/**
 * One side edited, the other deleted. Default lets the delete win: an edit should not
 * resurrect a row the user removed on another device unless the project says so.
 */
export type EditVsDeletePolicy = "delete-wins" | "edit-wins" | "ask-user";

/** Per-field rule used when `onEdit` is `"merge"`. Omitted fields use `"lww"`. */
export type FieldRule = "local" | "remote" | "lww";

export type ConflictResolver = (local: SyncRecord, remote: SyncRecord) => ConflictResolution;

export interface TableConflictPolicy {
  /** Two edits of a live row. Default `"lww"`. */
  onEdit?: EditPolicy;
  /** Field rules for `onEdit: "merge"`. This is not a three-way merge; there is no stored ancestor. */
  fields?: Record<string, FieldRule>;
  /** Edit against a delete. Default `"delete-wins"`. Decided before `onEdit`. */
  onEditVsDelete?: EditVsDeletePolicy;
  /**
   * Replaces the built-in rules for this table, including edit-vs-delete.
   * Use it for a project-specific merge (for example a three-way merge against a stored base).
   */
  resolve?: ConflictResolver;
}

/** Keyed by `entityType` (the table name passed to `enqueue`). Omitted tables use the defaults. */
export type ConflictPolicies = Record<string, TableConflictPolicy | undefined>;

export type ConflictResolution =
  | { outcome: "apply-local" }
  | { outcome: "apply-remote" }
  | { outcome: "merged"; record: SyncRecord }
  | { outcome: "needs-user" };

export const DEFAULT_ON_EDIT: EditPolicy = "lww";
export const DEFAULT_ON_EDIT_VS_DELETE: EditVsDeletePolicy = "delete-wins";

/** Sync columns. They are not merged as content; the server assigns `version` and timestamps. */
export const SYNC_META_KEYS: ReadonlySet<string> = new Set([
  "id",
  "version",
  "updated_at",
  "deleted_at",
  "base_version",
]);

export function isSyncRecord(value: unknown): value is SyncRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function recordVersion(record: SyncRecord): number | null {
  return typeof record.version === "number" && Number.isFinite(record.version) ? record.version : null;
}

export function isDeleted(record: SyncRecord): boolean {
  return record.deleted_at != null && record.deleted_at !== "";
}
