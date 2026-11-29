/**
 * Optimistic concurrency for one row. Pair with `withIdempotency` (see the comment at the bottom).
 *
 * The client sends the `version` it read (`If-Match`, or `base_version` in the JSON body).
 * The write lands only when the stored row is still at that version; the server then
 * increments `version`. A mismatch returns 409 `{ error: "version_conflict", record }` with
 * the current row, including a tombstone (`deleted_at`) when the other device deleted it.
 *
 * That 409 is not `{ error: "in_progress" }`. `in_progress` means "this Idempotency-Key is
 * still running". `version_conflict` means "the row moved". The handler below returns it as
 * a finished response, so the idempotency layer stores it and will replay it for that key.
 * The client resolves the conflict and sends a new key. Retrying the old key returns the
 * stored 409 forever.
 */
export interface VersionedRow {
  id: string;
  version: number;
  updated_at: string;
  deleted_at: string | null;
  fields: Record<string, unknown>;
}

export interface VersionedStore {
  get(userId: string, id: string): Promise<VersionedRow | null>;
  save(userId: string, row: VersionedRow): Promise<void>;
}

const RESERVED = new Set(["id", "version", "updated_at", "deleted_at", "base_version"]);

/** Integer version from `If-Match` (`3` or `"3"` or `W/"3"`) or from `body.base_version`. */
export function readBaseVersion(request: Request, body: unknown): number | null {
  const header = request.headers.get("If-Match");
  if (header) {
    const fromHeader = parseVersion(header.trim().replace(/^W\//, "").replaceAll('"', ""));
    if (fromHeader !== null) return fromHeader;
  }
  if (typeof body === "object" && body !== null && "base_version" in body) {
    return parseVersion((body as { base_version: unknown }).base_version);
  }
  return null;
}

export function versionConflictResponse(row: VersionedRow): Response {
  return Response.json({ error: "version_conflict", record: toClientRecord(row) }, { status: 409 });
}

/** Flat record the client resolver reads: sync columns plus the row's fields. */
export function toClientRecord(row: VersionedRow): Record<string, unknown> {
  return {
    ...row.fields,
    id: row.id,
    version: row.version,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
  };
}

function clientUpdatedAt(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value) return value;
  return null;
}

/**
 * Apply `patch` or a tombstone when `baseVersion` matches the stored row.
 * Returns the saved row, or a 404 / 409 Response the route should return as-is.
 *
 * A successful update clears `deleted_at` (the writer cited the tombstone's version, so
 * the conflict policy already decided the edit should live). A delete sets `deleted_at`
 * and still increments `version`. The row stays until you purge old tombstones.
 * Client-supplied `version` and `deleted_at` are ignored. `updated_at` is kept when the
 * client sent one (epoch milliseconds or an ISO string): the tie-break is when the person
 * edited, not when the request arrived. Missing `updated_at` falls back to server time.
 */
export async function applyVersionedUpdate(
  store: VersionedStore,
  input: {
    userId: string;
    id: string;
    baseVersion: number | null;
    patch: Record<string, unknown>;
    /** Tombstone the row instead of removing it. */
    delete?: boolean;
    now?: () => string;
  },
): Promise<VersionedRow | Response> {
  const current = await store.get(input.userId, input.id);
  if (!current) return Response.json({ error: "not_found" }, { status: 404 });
  if (input.baseVersion === null || current.version !== input.baseVersion) {
    return versionConflictResponse(current);
  }

  const now = (input.now ?? (() => new Date().toISOString()))();
  const fields: Record<string, unknown> = { ...current.fields };
  for (const [key, value] of Object.entries(input.patch)) {
    if (RESERVED.has(key)) continue;
    fields[key] = value;
  }

  const next: VersionedRow = {
    id: current.id,
    version: current.version + 1,
    updated_at: clientUpdatedAt(input.patch.updated_at) ?? now,
    deleted_at: input.delete ? now : null,
    fields,
  };
  await store.save(input.userId, next);
  return next;
}

function parseVersion(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return Number(value);
  return null;
}

/* Usage inside the handler passed to withIdempotency (idempotency.ts):

export async function PATCH(request: Request) {
  const user = await requireUser(request);
  const body = await request.json();
  return withIdempotency(
    request,
    { userId: user.id, store: idempotencyStore, fingerprint: JSON.stringify(body) },
    async () => {
      const result = await applyVersionedUpdate(rows, {
        userId: user.id,
        id: String(body.id),
        baseVersion: readBaseVersion(request, body),
        patch: body,
        delete: body.deleted === true,
      });
      if (result instanceof Response) return result; // 404, or 409 version_conflict
      return Response.json(toClientRecord(result)); // same shape as the conflict record
    },
  );
}

The 409 from applyVersionedUpdate is a finished client error, so withIdempotency stores it
and replays that body for the same key. `{ error: "in_progress" }` is the other 409: the
wrapper returns it itself, before the handler, while the first attempt is still running,
and the client retries that same key.
*/
