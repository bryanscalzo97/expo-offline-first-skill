/**
 * Turns a `version_conflict` body into one outbox action. Pure: the provider performs the I/O.
 *
 * - `rebase`        — local wins, or a field merge. New body (when merged), server version as
 *                     the next base. The caller also mints a new Idempotency-Key.
 * - `accept-remote` — server row wins. Apply it locally and finish the job. No second POST.
 * - `ask-user`      — policy asked, or an automatic rebase already failed once this session.
 * - `unresolved`    — no record, or the job has no table. Fail it; do not guess.
 */
import { contentPayload, localRecord, resolveConflict } from "./resolve";
import { isSyncRecord, recordVersion, type ConflictPolicies, type SyncRecord } from "./schema";

/** One automatic rebase per job per session. A second conflict asks the user instead of looping. */
export const MAX_AUTO_REBASES = 1;

export type ConflictPlan =
  | { type: "unresolved" }
  | { type: "ask-user"; remote: SyncRecord }
  | { type: "accept-remote"; remote: SyncRecord }
  | { type: "rebase"; remote: SyncRecord; baseVersion: number | null; payload: unknown };

export function conflictRecordFromBody(body: unknown): SyncRecord | null {
  if (!isSyncRecord(body)) return null;
  if (body.error !== "version_conflict") return null;
  return isSyncRecord(body.record) ? body.record : null;
}

export function planConflict(input: {
  entityType: string | null;
  payload: unknown;
  baseVersion: number | null;
  body: unknown;
  policies?: ConflictPolicies;
  autoRebases: number;
  maxAutoRebases?: number;
}): ConflictPlan {
  const remote = conflictRecordFromBody(input.body);
  if (!remote || !input.entityType) return { type: "unresolved" };

  const resolution = resolveConflict(
    localRecord(input.payload, input.baseVersion),
    remote,
    input.entityType,
    input.policies,
  );
  if (resolution.outcome === "needs-user") return { type: "ask-user", remote };
  if (resolution.outcome === "apply-remote") return { type: "accept-remote", remote };

  const max = input.maxAutoRebases ?? MAX_AUTO_REBASES;
  if (input.autoRebases >= max) return { type: "ask-user", remote };

  const payload = resolution.outcome === "merged" ? contentPayload(resolution.record) : input.payload;
  return {
    type: "rebase",
    remote,
    baseVersion: recordVersion(remote) ?? input.baseVersion,
    payload,
  };
}

/** "Keep mine": the queued body stands, cited against the version the server just reported. */
export function keepMineBaseVersion(remote: SyncRecord, current: number | null): number | null {
  return recordVersion(remote) ?? current;
}
