# Server: honoring Idempotency-Key

Code: [`examples/server/idempotency.ts`](../examples/server/idempotency.ts)

The client guarantees it sends the same key for the same logical operation. The server must
guarantee that a key is **processed at most once** and that a replay returns the **original
response**. Without this half, "retry on reconnect" can double-charge.

## Algorithm

1. Read `Idempotency-Key` (validate it is a UUID). Scope it per user: `(user_id, key)`.
2. Fingerprint the request (hash of the body / relevant fields).
3. Atomically reserve: `INSERT ... (status='in_progress') ON CONFLICT DO NOTHING`.
   The **unique constraint** is the lock; do not do "SELECT then INSERT".
4. Reserved -> run the handler. On success (or deterministic 4xx) store status + body, mark
   `completed`. On a 5xx/exception **before any side effect**, delete the reservation so a
   retry can run.
5. Not reserved -> load the record:
   - different fingerprint -> `422` (key reused for another request: client bug)
   - `in_progress` -> `409` `{ error: "in_progress" }` + `Retry-After` (client treats it as transient
     and retries the **same** key)
   - `completed` -> return the stored status/body, header `Idempotent-Replayed: true`
6. Expire keys after 24-72 h (longer than the client's max offline window + retries).

## Charges and side effects

- Do the irreversible part (charge, quota decrement, external API call) **inside the reserved
  section**, and store its result in the same transaction as `completed` when possible.
- Payment providers (Stripe, etc.) accept their own idempotency key: pass the same client UUID
  (or a derivation) through so the provider deduplicates too.
- If the handler can fail after charging, store the result as `completed` anyway (the client
  receives it on replay) rather than releasing the key.

## Two different 409s

`409` is not one error. The body says which.

| Body | Who returns it | Client |
| --- | --- | --- |
| `{ "error": "in_progress" }` | This wrapper, while the first attempt of the key is still running. The row stays `in_progress`; the response is **not** stored as the final answer. | Transient. Back off (the example uses its own backoff; `Retry-After` is a hint). Retry the **same** key. |
| `{ "error": "version_conflict", "record": { ... } }` | The resource handler (`examples/server/conflict.ts`), when the row's `version` no longer matches `If-Match` / `base_version`. | Not transient. A finished 4xx is stored by the algorithm above, so a retry of this key **replays the 409** and never runs the handler again. Resolve the conflict, then send a **new** key with `If-Match` set to `record.version`. |

The fingerprint of the rebase may be identical to the failed attempt (the body didn't change, only
`If-Match` did). The key still has to be new, because the old key's stored response is the 409.
See `conflicts.md` for the policy that decides whether to resend, take the server row, or ask.

A third, rare 409 `{ "error": "conflict" }` is the reservation race in `withIdempotency` (the
`INSERT` lost and the row was gone before the `SELECT`). The example client treats that as
`rejected`. Close the race on the server (retry the read) rather than teaching the client to
guess.

## Client handling of responses

- `409` `{ "error": "in_progress" }` -> transient (back off, retry with the **same** key).
- `409` `{ "error": "version_conflict", "record" }` -> do not retry this key. Resolve, new key.
- `422 idempotency_key_reused` -> permanent failure, log it.
- Replayed `2xx` -> treat exactly like a first success.
