/**
 * Pure state rules for a durable outbox. No I/O, no React: unit-test it directly.
 *
 * pending ──send──▶ sending ──ok──▶ apply ──ok──▶ done ──▶ (row deleted)
 *    ▲                 │              └──throws──▶ failed (apply)  response kept, Retry reapplies
 *    └──transient──────┤ (backoff, up to MAX_AUTO_ATTEMPTS)
 *                      ├──version_conflict──▶ policy: rebase | accept remote | failed (conflict)
 *                      └──permanent / exhausted──▶ failed ──manual retry──▶ pending
 *
 * A conflict is `failed` + code `conflict`, not a new status. The v1 CHECK constraint
 * only allows pending/sending/failed/done, and a new status would mean rebuilding the table.
 */

export type OutboxStatus = "pending" | "sending" | "failed" | "done";

export type OutboxErrorCode =
  | "network" // fetch could not reach the server
  | "unavailable" // 503 / maintenance
  | "server" // 502 / 504 / 500 from a gateway
  | "in_progress" // 409 { error: "in_progress" }: same key still running, retry it
  | "rate_limited" // 429 or quota: never retried automatically
  | "auth" // 401 / 403: needs the user
  | "rejected" // any other 4xx / validation error
  | "conflict" // 409 { error: "version_conflict" }: do not retry this key
  | "apply" // server response is saved; applying it locally threw
  | "interrupted" // app killed while sending, server may have processed it
  | "file_missing"; // the attached file is gone from disk

export interface OutboxJobState {
  status: OutboxStatus;
  /** Send attempts since the job was created or manually retried. */
  attempts: number;
  lastErrorCode: OutboxErrorCode | null;
  /** Epoch ms before which a pending job must not be sent (backoff). */
  nextAttemptAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export const MAX_AUTO_ATTEMPTS = 3;
export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

const TRANSIENT: ReadonlySet<OutboxErrorCode> = new Set(["network", "unavailable", "server", "in_progress"]);

export function isTransient(code: OutboxErrorCode): boolean {
  return TRANSIENT.has(code);
}

/**
 * Body of an HTTP error, parsed when it was stored as a string.
 * `version_conflict` carries the remote row here; `classifyError` only needs `error`.
 */
export function httpErrorBody(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("body" in error)) return undefined;
  const body = (error as { body: unknown }).body;
  if (typeof body !== "string") return body;
  if (!body) return null;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
}

/**
 * Maps a thrown request error to an outbox error code. Expects HTTP errors to carry `status`.
 * The two 409s are different: `in_progress` retries the same key; `version_conflict` does not
 * (that key's stored response is the 409, so a retry would replay it forever).
 */
export function classifyError(error: unknown): OutboxErrorCode {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status: unknown }).status)
      : undefined;
  if (status !== undefined && Number.isFinite(status)) {
    if (status === 409) {
      const name = errorName(httpErrorBody(error));
      if (name === "in_progress") return "in_progress";
      if (name === "version_conflict") return "conflict";
    }
    if (status === 429) return "rate_limited";
    if (status === 401 || status === 403) return "auth";
    if (status === 503) return "unavailable";
    if (status === 500 || status === 502 || status === 504) return "server";
    return "rejected";
  }
  // fetch rejects with a TypeError when the server can't be reached.
  if (error instanceof TypeError) return "network";
  return "rejected";
}

/**
 * `send` failures are classified from the HTTP status. `apply` failures are not: the response
 * is already on disk, and a TypeError from cache code must not look like a dropped connection
 * or trigger another POST.
 */
export function codeForOutboxError(phase: "send" | "apply", error: unknown): OutboxErrorCode {
  if (phase === "apply") return "apply";
  return classifyError(error);
}

function errorName(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const name = (body as { error: unknown }).error;
  return typeof name === "string" ? name : undefined;
}

/** Exponential backoff with jitter: ~2s, 4s, 8s… capped at 5 minutes. */
export function backoffDelay(attempts: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, attempts - 1);
  const base = Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_MAX_MS);
  return Math.round(base * (0.8 + random() * 0.4)); // ±20%
}

export function startSending<T extends OutboxJobState>(job: T, now: number): T {
  return { ...job, status: "sending", attempts: job.attempts + 1, nextAttemptAt: null, updatedAt: now };
}

export function markDone<T extends OutboxJobState>(job: T, now: number): T {
  return { ...job, status: "done", lastErrorCode: null, nextAttemptAt: null, updatedAt: now };
}

export function markFailure<T extends OutboxJobState>(
  job: T,
  code: OutboxErrorCode,
  now: number,
  random?: () => number,
): T {
  if (isTransient(code) && job.attempts < MAX_AUTO_ATTEMPTS) {
    return {
      ...job,
      status: "pending",
      lastErrorCode: code,
      nextAttemptAt: now + backoffDelay(job.attempts, random),
      updatedAt: now,
    };
  }
  return { ...job, status: "failed", lastErrorCode: code, nextAttemptAt: null, updatedAt: now };
}

/**
 * The user tapped Retry: start over with a fresh attempt budget, same Idempotency-Key.
 * A `conflict` is not retried this way; Keep mine mints a new key, Take theirs applies the server row.
 */
export function manualRetry<T extends OutboxJobState>(job: T, now: number): T {
  if (job.status !== "failed" || job.lastErrorCode === "conflict") return job;
  return { ...job, status: "pending", attempts: 0, lastErrorCode: null, nextAttemptAt: null, updatedAt: now };
}

/**
 * A job left in "sending" after an app kill may already have been processed by the server.
 * - Server honors Idempotency-Key: resending is safe, put it back to pending.
 * - Server does NOT: never resend on your own; fail it and let the user decide.
 */
export function recoverInterrupted<T extends OutboxJobState>(
  job: T,
  now: number,
  options: { serverIsIdempotent: boolean },
): T {
  if (job.status !== "sending") return job;
  if (options.serverIsIdempotent) {
    return { ...job, status: "pending", nextAttemptAt: null, updatedAt: now };
  }
  return { ...job, status: "failed", lastErrorCode: "interrupted", nextAttemptAt: null, updatedAt: now };
}

export function canCancel(job: OutboxJobState): boolean {
  return job.status === "pending" || job.status === "failed";
}

/**
 * Retry resends the same Idempotency-Key. A `conflict` must not: that key already stores the
 * 409. The user resolves it with Keep mine / Take theirs, which mints a new key or applies
 * the server row.
 */
export function canRetry(job: OutboxJobState): boolean {
  return job.status === "failed" && job.lastErrorCode !== "conflict";
}

export function isReady(job: OutboxJobState, now: number): boolean {
  return job.status === "pending" && (job.nextAttemptAt === null || job.nextAttemptAt <= now);
}

/** Oldest ready job first, one at a time (nothing is picked while another job is sending). */
export function pickNext<T extends OutboxJobState>(jobs: readonly T[], now: number): T | undefined {
  if (jobs.some((job) => job.status === "sending")) return undefined;
  return jobs.filter((job) => isReady(job, now)).sort((a, b) => a.createdAt - b.createdAt)[0];
}

/** When the processor should wake up for the next backed-off job, if any. */
export function nextWakeAt(jobs: readonly OutboxJobState[]): number | null {
  const times = jobs
    .filter((job) => job.status === "pending" && job.nextAttemptAt !== null)
    .map((job) => job.nextAttemptAt as number);
  return times.length > 0 ? Math.min(...times) : null;
}

/** What a pending card shows. `conflict` is a failed job waiting on the user. */
export type OutboxDisplayState = "waiting" | "sending" | "failed" | "conflict";

export function displayState(job: OutboxJobState): OutboxDisplayState | null {
  if (job.status === "pending") return "waiting";
  if (job.status === "sending") return "sending";
  if (job.status === "failed" && job.lastErrorCode === "conflict") return "conflict";
  if (job.status === "failed") return "failed";
  return null;
}

interface CoalesceJob extends OutboxJobState {
  entityType: string | null;
  entityId: string | null;
}

/**
 * Fold a newer edit into an unsent pending job for the same row, and keep that job's key.
 * `attempts === 0` means the key has never been on the wire. After a send attempt the key
 * is bound to that body (a different body with the same key is a 422); enqueue a new job.
 */
export function findCoalesceTarget<T extends CoalesceJob>(
  jobs: readonly T[],
  entity: { entityType?: string | null; entityId?: string | null },
): T | undefined {
  if (!entity.entityType || !entity.entityId) return undefined;
  return jobs.find(
    (job) =>
      job.entityType === entity.entityType &&
      job.entityId === entity.entityId &&
      job.status === "pending" &&
      job.attempts === 0,
  );
}

interface AdvanceJob extends CoalesceJob {
  id: string;
  baseVersion: number | null;
}

/**
 * Unsent jobs for a row whose write just landed can cite the new server version.
 * Jobs that have already been sent keep their key and their original base: changing the
 * base would change a request the server may already have stored.
 */
export function jobsToAdvance<T extends AdvanceJob>(
  jobs: readonly T[],
  committed: { id: string; entityType: string | null; entityId: string | null },
  version: number,
): T[] {
  if (!committed.entityType || !committed.entityId) return [];
  return jobs.filter(
    (job) =>
      job.id !== committed.id &&
      job.entityType === committed.entityType &&
      job.entityId === committed.entityId &&
      job.status === "pending" &&
      job.attempts === 0 &&
      job.baseVersion !== version,
  );
}

/** `version` on a success response, when the server returned the row it stored. */
export function versionFromResponse(response: unknown): number | null {
  if (typeof response !== "object" || response === null || !("version" in response)) return null;
  const version = (response as { version: unknown }).version;
  return typeof version === "number" && Number.isFinite(version) ? version : null;
}

/** i18n key for a failed job's message. Every user-facing string goes through i18n. */
export function errorMessageKey(code: OutboxErrorCode | null): string {
  return `outbox.errors.${code ?? "rejected"}`;
}
