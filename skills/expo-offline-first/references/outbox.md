# Durable outbox (expo-sqlite)

Code: [`examples/outbox/`](../examples/outbox/): `state.ts` (pure rules), `state.test.ts`,
`migrate.ts` (schema v2), `outbox-db.ts` (SQLite + files), `OutboxProvider.tsx` (processor),
`send-job.ts` (fetch with key). Conflict policy: [`conflicts.md`](./conflicts.md).

## When something goes into the outbox

```ts
async function submit(payload, photoUri) {
  if (!onlineManager.isOnline()) {
    await outbox.enqueue({ kind: "create-post", payload, attachmentUri: photoUri });
    toast(t("outbox.queuedToast")); // non-blocking confirmation
    return;
  }
  // online: send directly (still with an Idempotency-Key), OR always go through the outbox.
}
```

Routing **every** write of that kind through the outbox (online or not) is simpler and gives
one code path. Sending directly when online is fine if both paths use the same request function.

## Schema

```sql
CREATE TABLE outbox (
  id TEXT PRIMARY KEY NOT NULL,        -- stable row id; also the attachment file name
  kind TEXT NOT NULL,                  -- routes to a sender
  status TEXT NOT NULL,                -- pending | sending | failed | done
  payload TEXT NOT NULL,               -- JSON, no file bytes
  attachment TEXT,                     -- path RELATIVE to Documents
  response TEXT,                       -- server answer, saved before applying
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  next_attempt_at INTEGER,             -- backoff, epoch ms
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- v2, all nullable. Null on creates, uploads, and other one-shot jobs.
  entity_type TEXT,                    -- table name; selects the conflict policy
  entity_id TEXT,                      -- server id of the row
  base_version INTEGER,                -- version the edit was based on; sent as If-Match
  idempotency_key TEXT,                -- header. Starts equal to id. A rebase replaces it.
  conflict_record TEXT                 -- server row, while the user is choosing
);
CREATE INDEX outbox_status_created ON outbox (status, created_at);
CREATE INDEX outbox_entity ON outbox (entity_type, entity_id);
```

Separate DB file (`outbox.db`), WAL mode. `id` and `idempotency_key` start as the same UUID.
Transient retries send that key again. A version-conflict rebase writes a new
`idempotency_key` and leaves `id` alone, so `Documents/outbox/<id>.<ext>` does not move.

## Migrations

`PRAGMA user_version`, applied by [`examples/outbox/migrate.ts`](../examples/outbox/migrate.ts)
from `outbox-db.ts`. Fresh databases are created at v2. A database this skill already shipped
is at v1: the table exists and `user_version` is 1, with no extra columns. v2 runs `ALTER TABLE
... ADD COLUMN` for each missing column, backfills `idempotency_key = id`, adds the entity
index, then sets `user_version = 2`.

The plan checks `PRAGMA table_info` before each `ADD COLUMN`, so a crash between an `ALTER` and
the version bump just runs again on the next launch. Don't bump `user_version` without the
`ALTER`s. v1 did that, and existing installs are the reason the v2 step is an upgrade rather
than a new `CREATE TABLE`.

A conflict does not add a status. The v1 `CHECK` allows `pending`, `sending`, `failed`, and
`done`. A new status means rebuilding the table. A job waiting on the user is `failed` with
`last_error_code = 'conflict'`.

## State machine

```
pending ──send──▶ sending ──ok──▶ apply ──ok──▶ done ──▶ row deleted
   ▲                 │              └──throws──▶ failed (apply), response kept
   └──transient──────┤  network / 503 / 5xx / 409 in_progress
                     ├──409 version_conflict──▶ policy (see conflicts.md)
                     └──permanent or exhausted──▶ failed ──Retry──▶ pending (attempts reset)
```

| Error | Code | Auto-retry |
| --- | --- | --- |
| `fetch` TypeError | `network` | yes, and stop the loop until reconnect |
| 503 | `unavailable` | yes |
| 500 / 502 / 504 | `server` | yes |
| 409 `{ error: "in_progress" }` | `in_progress` | yes, **same** key |
| 409 `{ error: "version_conflict", record }` | `conflict` | **no**. The key is spent. Policy rebases with a new key, accepts the server row, or asks. |
| 429 / quota | `rate_limited` | **no**: retrying burns quota or gets you banned |
| 401 / 403 | `auth` | no: needs the user |
| other 4xx | `rejected` | no: the payload is wrong |
| `apply()` threw after the response was saved | `apply` | no. Retry reapplies the saved response and does not POST again. |
| file gone | `file_missing` | no |
| killed mid-send | `interrupted` | only if the server is idempotent |

Every transition is persisted to SQLite **before** the side effect it guards (mark `sending`
before the request; save `response` before applying it).

## Files: copy to Documents

Image pickers and cameras return URIs in **Caches/tmp** which the OS can purge. On enqueue, copy
into `Paths.document/outbox/<id>.<ext>` **before** inserting the row, and store the **relative**
path (the absolute container path changes across app updates on iOS). Never store base64 in
SQLite. Delete the file together with the row.

## Client UUID as the Idempotency-Key

Generate the id on the device at enqueue time (`expo-crypto` `randomUUID()`). `idempotencyKey`
starts as that id and is sent as `Idempotency-Key` on **every** attempt of that request.
Retries, reconnect flushes and post-crash resends then map to the same server operation.

A new key is created in two cases: the user creates a new item, or a `version_conflict` is
resolved in favor of the local write (the old key's stored response is the 409, so reusing it
replays the conflict). See `idempotency.md` for the two 409s.

## Coalesce unsent edits of the same row

Five offline edits of one note, before any of them is sent, are one job: same id, same key,
latest payload. `findCoalesceTarget` only matches `status = 'pending'` and `attempts === 0`.
`startSending` increments `attempts` before the request, so a job that has left the device (or
might have) is never rewritten. A later edit becomes a new job and may conflict with your own
first write; the conflict policy resolves that. Folding a new body into a key that was already
sent is a 422 `idempotency_key_reused`.

## Save the response before applying it

`send` -> `saveResponse(id, response)` -> `apply(job, response)` -> `markDone` -> delete. If the
app dies after the server answered, the row is still `sending` with `response` set. Recovery
puts it back to `pending`, and the next flush applies the saved response **without calling the
server again**. This is what makes "paid" results safe even without server idempotency.

Do not save a `version_conflict` body into `response`. Recovery would treat it as the success
payload and skip the POST that should carry the new key.

### If `apply()` throws

The server has already accepted the write (or returned a stored replay). The throw is a local
failure. It is not passed through `classifyError`: a `TypeError` from cache code must not look
like a dropped connection, and it must not trigger another POST.

The job goes to `failed` with code `apply`. The saved response stays. There is no automatic
retry; the same local bug would loop. **Retry** runs `apply` again with the saved response and
does not call the server.

A kill is the other path: the process dies inside `apply`, the row is still `sending`, and
recovery (below) reapplies on the next launch with no tap required.

## Triggers

Flush when:

1. the provider mounts (after load + recovery)
2. `onlineManager` reports online
3. `AppState` becomes `active`
4. the backoff timer for the earliest `nextAttemptAt` fires
5. a job is enqueued or manually retried

## Single-flight

One flush loop at a time (`processingRef`). A trigger during a flush sets `flushAgainRef` and the
loop runs once more. `pickNext` returns nothing while any job is `sending`, and picks the oldest
ready job: ordered, no parallel duplicate sends. If a job fails with `network`, stop the loop
(don't burn other jobs' attempts) and wait for the reconnect trigger.

## Recovery after an app kill

On load: `purge()` (done rows, orphan files), then for every row still `sending`:

- `response` present -> back to `pending` (applying it is free)
- server honors Idempotency-Key -> back to `pending` (resend replays the stored result)
- otherwise -> `failed` / `interrupted`, user decides ("Retrying may send it again")

## Cleanup

- delete row + file on done and on Remove
- `purge()` at startup: `done` rows left behind and files with no row
- consider expiring `failed` jobs older than N days with a visible notice, never silently

## Background execution

The outbox runs while the app is in the foreground. If you need uploads to continue in the
background, use `expo-background-task` to call the same flush (iOS gives you no guarantees on
timing) or a native background `URLSession` upload. The SQLite outbox stays the source of truth.

## Version conflicts

Handled in the provider when `classifyError` returns `conflict` and the job has an
`entityType`. The plan is pure (`examples/conflicts/plan.ts`):

- **rebase** — local wins, or a field merge. New `idempotencyKey`, `base_version` set to
  `record.version`, payload replaced when the policy merged. One automatic rebase per job.
  A second conflict in the same session asks the user instead of looping.
- **accept remote** — server row wins, or the user tapped Take theirs. `saveResponse` with the
  record, `apply`, mark done. No second POST.
- **ask** — `onEdit: "ask-user"`, edit-vs-delete set to ask, or the automatic rebase already
  failed once. `failed` + `conflict`, `conflict_record` holds the server row. The card shows
  Keep mine / Take theirs. Retry stays hidden (`canRetry` is false for this code).
- **unresolved** — no `entityType`, or the body had no `record`. Fail the job. No buttons.

After a successful write whose body includes `version`, unsent (`attempts === 0`) jobs for that
same row adopt it as `base_version`. Jobs already sent keep the base their key was bound to.

Full policy, tombstones, and the server contract: [`conflicts.md`](./conflicts.md).

## Showing jobs

`useOutbox().jobs` (everything not done) renders as **pending cards** where the result will
appear. See `offline-ux.md` and [`examples/ui/PendingCard.tsx`](../examples/ui/PendingCard.tsx).
