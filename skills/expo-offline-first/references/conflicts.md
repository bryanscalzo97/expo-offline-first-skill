# Optional: conflicts when two devices edit one row

Code: [`examples/conflicts/`](../examples/conflicts/) (`schema.ts`, `resolve.ts`, `plan.ts`) and the
server half [`examples/server/conflict.ts`](../examples/server/conflict.ts). The outbox wires it
up in [`examples/outbox/`](../examples/outbox/).

This is not a sync engine. The server stays the source of truth. The outbox still sends one
write at a time, with an `Idempotency-Key`. What this adds is a way to decide what happens
when that write loses a race with another device. Do not adopt PowerSync, WatermelonDB, or a
CRDT for this. Those are for realtime collaboration, days of full offline CRUD, or large local
queries (`decide-architecture.md`).

## When the plain outbox is enough

Leave this layer out when writes are creates, uploads, payments, form submits, or anything else
that does not update a row another device might also update. Those jobs omit `entityType`. A
`version_conflict` on one of them fails the job; nothing is merged automatically.

Also leave it out for a toggle or a rename that only happens on one device, and for low-stakes
edits that can use an optimistic mutation and be lost on an app kill.

## When to turn it on

Turn it on when the same row can be updated or deleted from a second phone, a tablet, or the
web, and you can name a winner per table (or ask the person). You need:

- the three columns in [`examples/conflicts/schema.ts`](../examples/conflicts/schema.ts) on the
  entity table and on the cached row: `version`, `updated_at`, `deleted_at`
- the server contract below
- `entityType`, `entityId`, and `baseVersion` on the outbox job

```ts
await outbox.enqueue({
  kind: "update-note",
  entityType: "notes",
  entityId: note.id,
  baseVersion: note.version, // the version this edit was based on
  payload: { title, body, updated_at: Date.now() },
});
```

Creates still go through the outbox with no entity fields. The first response's `id` and
`version` are what later edits cite.

## Configure the policy per table

The skill's default is **last-write-wins by version**. A delete wins over an edit. Pass
`conflictPolicies` to override that per table. A table you leave out keeps the default.

```ts
const conflictPolicies: ConflictPolicies = {
  notes: { onEdit: "lww", onEditVsDelete: "delete-wins" }, // the default, written out
  invoices: { onEdit: "server-wins" },
  drafts: { onEdit: "ask-user" },
  contacts: {
    onEdit: "merge",
    fields: { displayName: "lww", phone: "local", avatarUrl: "remote" },
  },
};

<OutboxProvider send={sendJob} apply={applyRemote} conflictPolicies={conflictPolicies}>
```

| `onEdit` | Two live edits | What the outbox does |
| --- | --- | --- |
| `"lww"` (default) | Higher `version` wins. A queued edit is `baseVersion + 1`. Same version (or a missing version): later `updated_at` wins. A tie takes the server row, so devices converge. | Local wins: resend the queued body with the server's `version` as `If-Match` and a **new** `Idempotency-Key`. Server wins: apply the returned row, mark the job done, no second POST. |
| `"server-wins"` | The server row wins even when the local edit looks newer. | Apply the returned row. The queued edit is dropped. |
| `"merge"` | Each field is `"local"`, `"remote"`, or `"lww"` (the default for fields you don't name). | Resend the merged body on the server's `version`, with a new key. This is not a three-way merge; there is no stored ancestor. |
| `"ask-user"` | No winner is picked. | The job stays `failed` with code `conflict`. The pending card shows **Keep mine** / **Take theirs**. |

`onEditVsDelete` is decided first, before `onEdit`:

| Value | Result |
| --- | --- |
| `"delete-wins"` (default) | The tombstone wins, even when the edit has a later `updated_at`. |
| `"edit-wins"` | The edit wins. The resend cites the tombstone's `version`; the server clears `deleted_at`. |
| `"ask-user"` | Same card as `onEdit: "ask-user"`. |

`version` is the server's counter, incremented once per accepted write. Prefer it over
`updated_at`. A queued edit counts as **one generation past `baseVersion`** (the same number
the server will store if this write lands on that base). Two phones that both edited version 7
are both generation 8, so the tie-break is `updated_at`, and the winner does not depend on
which phone reconnects first. A skewed clock can still pick the older of those two. Keep the
offline window short for those tables, or set `onEdit: "ask-user"`. A row that has moved
further (someone synced and edited again, so the server is at 9) beats an edit that is still
generation 8, whatever the timestamps say.

Set `updated_at` on the payload when the person edits (epoch milliseconds or an ISO string).
The server stores that value and returns it on the next conflict, so the tie-break is the
edit time, not the time the request arrived. Send `baseVersion` as the version you read.
You don't have to bump `version` on the payload. The server ignores a client `version` and
assigns `stored + 1`. A project that needs a different clock passes `resolve`.

A table that needs something else (a three-way merge against a base you stored, a CRDT for one
field) passes `resolve(local, remote)`. That function replaces the built-in rules for the
table, including edit-vs-delete. Return one of `apply-local`, `apply-remote`, `merged`, or
`needs-user`.

## One automatic rebase, then ask

Last-write-wins and merge resend once. If that resend also conflicts (another device wrote
again while it was in flight), the job stops and the card asks the person. Two devices must
not be able to bounce a job forever. Keep mine is that same resend, with a new key, after the
person confirms. Take theirs applies the server row.

Jobs with no `entityType`, or a 409 body with no `record`, fail with `conflict` and no buttons.
Remove is still available. Don't guess a policy for a job that never named a table.

## Backend contract

On every update and delete of a versioned row:

1. Read the base version from `If-Match` (preferred) or `base_version` in the JSON body.
2. Compare it to the stored `version` inside the same transaction as the write.
3. Equal: apply the patch, set `version = version + 1`. Keep the client's `updated_at` when
   they sent one; otherwise set server time. Return the row (the client reads `version`
   and `updated_at` off it). The success body and the conflict `record` are the same shape.
4. Different, or the base version was missing: **do not write**. Return

```json
{ "error": "version_conflict", "record": { "id": "n1", "version": 5, "updated_at": "...", "deleted_at": null, "title": "..." } }
```

with HTTP 409. `record` is the current row, sync columns included.

Deletes set `deleted_at` and increment `version`. They do not `DELETE` the row. A successful
update that cites the tombstone's version clears `deleted_at` (the client only does that after
the policy chose the edit). Purge tombstones after your longest offline window.

This 409 is a different error from the idempotency layer's 409:

| Body | Who returns it | Meaning | Client |
| --- | --- | --- | --- |
| `{ "error": "in_progress" }` | `withIdempotency`, while the first attempt of this key is still running | Transient. | Back off. Retry the **same** key. |
| `{ "error": "version_conflict", "record": { ... } }` | Your update handler, when `version` moved | The row changed. The key is spent, because a finished 4xx is stored and replayed. | Do not retry this key. Resolve, then send a **new** key and `If-Match: <record.version>`. |

`examples/server/idempotency.ts` stores the `version_conflict` response. Replaying the old key
returns that stored 409 and never runs the handler again. That is why the rebase always mints
a new key. Details: `idempotency.md`.

## What the outbox changes

Nullable columns on `outbox` (schema v2, `examples/outbox/migrate.ts`):

| Column | Role |
| --- | --- |
| `entity_type`, `entity_id` | Which row, and which policy. Null on one-shot jobs. |
| `base_version` | Sent as `If-Match`. |
| `idempotency_key` | The header. Starts equal to `id`. `id` stays stable so the attachment path does not change. |
| `conflict_record` | The server row, while the card is asking the user. |

Coalesce only into a pending job with `attempts === 0` (the key has never been sent). Keep
that key, replace the payload with the latest edit. A job that has already been sent keeps
its key and its body; a later edit is a new job. Folding a new body into a used key is a 422.

There is no `conflict` status. v1's `CHECK` only allows `pending`, `sending`, `failed`, and
`done`, and a new status means rebuilding the table. A job waiting on the user is `failed`
with `last_error_code = 'conflict'`. Retry is hidden for that code: Retry would resend the
spent key.

After a successful write, unsent (`attempts === 0`) jobs for the same row adopt the new
`version` as their `base_version`. Jobs that have already been sent are left alone.

## Same device, twice

Five offline edits of one note, before anything is sent, become one job: one key, the latest
payload, the original base version. An edit made after a send has started is a second job. It
may `version_conflict` against your own first write. The same policy resolves it.
