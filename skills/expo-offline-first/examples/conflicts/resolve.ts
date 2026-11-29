/**
 * Pure conflict policy. No I/O, no React: unit-test it directly.
 *
 * `local` is the queued write (the device asking). `remote` is the row the server returned
 * in `{ error: "version_conflict", record }`. `table` selects the policy. A table with no
 * entry uses last-write-wins by version, and a delete wins over an edit.
 *
 * Outcomes:
 * - `apply-local`  — the queued write is newer. Resend it with `remote.version` as the base.
 * - `apply-remote` — the server row wins. Drop the queued write and store `remote`.
 * - `merged`       — field rules produced a new body. Resend that body on `remote.version`.
 * - `needs-user`   — the policy asked, or a custom resolver returned something unusable.
 */
import {
  DEFAULT_ON_EDIT,
  DEFAULT_ON_EDIT_VS_DELETE,
  SYNC_META_KEYS,
  isDeleted,
  isSyncRecord,
  recordVersion,
  type ConflictPolicies,
  type ConflictResolution,
  type FieldRule,
  type SyncRecord,
  type TableConflictPolicy,
} from "./schema";

export function policyFor(policies: ConflictPolicies | undefined, table: string): TableConflictPolicy {
  return policies?.[table] ?? {};
}

/**
 * The queued edit is one generation past the version it was based on. Two devices that both
 * edited version 7 are both generation 8, so `updated_at` breaks the tie and the winner does
 * not depend on who reconnects first. `payload.version` is not consulted: the server assigns
 * the counter and ignores a client-supplied one. With no base version, the payload's own
 * `version` is used (creates, and records that have not been versioned yet).
 */
export function localRecord(payload: unknown, baseVersion: number | null): SyncRecord {
  const source = isSyncRecord(payload) ? payload : {};
  const version = baseVersion !== null ? baseVersion + 1 : recordVersion(source);
  return { ...source, version };
}

/**
 * Positive when `a` is newer than `b`, negative when older, `0` on a tie or when both
 * clocks are missing. Version decides first. `updated_at` is used only when the versions
 * are equal or either side has no version (two offline edits of the same base).
 */
export function compareFreshness(a: SyncRecord, b: SyncRecord): number {
  const versionA = recordVersion(a);
  const versionB = recordVersion(b);
  if (versionA !== null && versionB !== null && versionA !== versionB) {
    return versionA > versionB ? 1 : -1;
  }
  const timeA = timeOf(a.updated_at);
  const timeB = timeOf(b.updated_at);
  if (timeA !== null && timeB !== null && timeA !== timeB) return timeA > timeB ? 1 : -1;
  return 0;
}

export function contentPayload(record: SyncRecord): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (SYNC_META_KEYS.has(key)) continue;
    payload[key] = value;
  }
  return payload;
}

export function resolveConflict(
  local: SyncRecord,
  remote: SyncRecord,
  table: string,
  policies?: ConflictPolicies,
): ConflictResolution {
  const policy = policyFor(policies, table);
  if (policy.resolve) {
    const decision = policy.resolve(local, remote);
    return isResolution(decision) ? decision : { outcome: "needs-user" };
  }

  const localDeleted = isDeleted(local);
  const remoteDeleted = isDeleted(remote);
  if (localDeleted !== remoteDeleted) {
    return resolveEditVsDelete(localDeleted, policy.onEditVsDelete ?? DEFAULT_ON_EDIT_VS_DELETE);
  }

  const rule = policy.onEdit ?? DEFAULT_ON_EDIT;
  if (rule === "ask-user") return { outcome: "needs-user" };
  if (rule === "server-wins") return { outcome: "apply-remote" };
  if (rule === "merge") return { outcome: "merged", record: mergeRecords(local, remote, policy.fields) };
  if (rule === "lww") return lastWriteWins(local, remote);
  return { outcome: "needs-user" };
}

function resolveEditVsDelete(
  localDeleted: boolean,
  rule: TableConflictPolicy["onEditVsDelete"],
): ConflictResolution {
  if (rule === "ask-user") return { outcome: "needs-user" };
  const deleteIsLocal = localDeleted;
  const deleteWins = (rule ?? DEFAULT_ON_EDIT_VS_DELETE) === "delete-wins";
  const localWins = deleteWins ? deleteIsLocal : !deleteIsLocal;
  return localWins ? { outcome: "apply-local" } : { outcome: "apply-remote" };
}

/** A tie applies the server row so every device converges on the same record. */
function lastWriteWins(local: SyncRecord, remote: SyncRecord): ConflictResolution {
  return compareFreshness(local, remote) > 0 ? { outcome: "apply-local" } : { outcome: "apply-remote" };
}

function mergeRecords(
  local: SyncRecord,
  remote: SyncRecord,
  fields: Record<string, FieldRule> | undefined,
): SyncRecord {
  const newer = compareFreshness(local, remote) > 0 ? local : remote;
  const record: SyncRecord = { ...remote };
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  for (const key of keys) {
    if (SYNC_META_KEYS.has(key)) continue;
    const rule = fields?.[key] ?? "lww";
    const source = rule === "local" ? local : rule === "remote" ? remote : newer;
    if (key in source) record[key] = source[key];
  }
  // The resend cites the server's current version. The server assigns the next one.
  record.id = remote.id ?? local.id;
  record.version = remote.version;
  record.updated_at = remote.updated_at;
  record.deleted_at = remote.deleted_at ?? null;
  return record;
}

function isResolution(value: ConflictResolution): boolean {
  if (!value || typeof value !== "object") return false;
  if (value.outcome === "apply-local" || value.outcome === "apply-remote" || value.outcome === "needs-user") {
    return true;
  }
  return value.outcome === "merged" && isSyncRecord(value.record);
}

function timeOf(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    // Epoch milliseconds survive a round trip through a TEXT column.
    if (/^[0-9]+$/.test(value)) {
      const asNumber = Number(value);
      return Number.isFinite(asNumber) ? asNumber : null;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}
