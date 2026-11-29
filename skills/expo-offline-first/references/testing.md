# Testing checklist

## Unit (no device)

The outbox rules are pure (`state.ts`): test them with `bun test` or Jest.
See [`examples/outbox/state.test.ts`](../examples/outbox/state.test.ts).

- [ ] transient error -> pending with backoff; exhausted -> failed
- [ ] 429 / 401 / 4xx -> failed immediately (never auto-retried)
- [ ] 409 `{ error: "in_progress" }` -> `in_progress`, retried with the same key
- [ ] 409 `{ error: "version_conflict", record }` -> `conflict`, not retried; Retry is a no-op
- [ ] a bare 409, or 409 `{ error: "conflict" }`, stays `rejected`
- [ ] `apply` phase maps to `apply`, even when the thrown value is a `TypeError`
- [ ] coalesce only matches pending jobs with `attempts === 0` for the same entity
- [ ] a committed `version` advances `base_version` only on other unsent jobs for that row
- [ ] manual retry resets attempts; no-op when not failed; no-op on `conflict`
- [ ] `recoverInterrupted` respects `serverIsIdempotent`
- [ ] `pickNext` single-flight + oldest first; `nextWakeAt` = earliest backoff
- [ ] `classifyError` mapping (TypeError -> network, status codes, both 409 bodies)
- [ ] conflict policy: higher `version` beats a later `updated_at`; equal versions use `updated_at`
- [ ] two devices, either reconnect order, the same edit survives
- [ ] edit vs delete: delete wins by default, in either direction; `edit-wins` flips it
- [ ] per-table `server-wins`, `ask-user`, and field `merge`
- [ ] a second automatic rebase asks the user
- [ ] v1 outbox schema upgrades to v2 without dropping rows; `idempotency_key` backfills from `id`
- [ ] indicator transitions: hidden -> offline -> back-online -> hidden; no back-online without offline
- [ ] ready notice: 0 -> null, 1 -> single, n -> group; delay waits for the indicator
- [ ] server idempotency (`examples/server/idempotency.test.ts`): same key + same body -> replay,
      different body -> 422, key still running -> 409 `in_progress`, 500 releases the key
- [ ] a handler 409 `version_conflict` is stored and replayed, so the client must use a new key
- [ ] server conflict (`examples/server/conflict.test.ts`): matching base version increments;
      a stale base version returns the current record and does not write; delete is a tombstone

## Simulator / emulator

- [ ] iOS Simulator follows the Mac's network: use **Network Link Conditioner** (Xcode Additional
      Tools) profiles "100% Loss" and "Very Bad Network", not just Wi-Fi off.
- [ ] Android emulator: Extended controls -> Cellular -> Data status / Network type; or
      `adb shell svc wifi disable && adb shell svc data disable`.
- [ ] Cold start offline: user stays signed in, cached screens render, no redirect to login.
- [ ] Submit offline: queued toast, pending card, nothing blocks.
- [ ] Reconnect: indicator shows "Back online", queue flushes in order, one grouped toast.
- [ ] Flaky network: backoff visible, no duplicate items on the server.
- [ ] Purchases / sign-in offline: clear alert before any native sheet.

## Kill tests (the ones that find real bugs)

- [ ] Queue 3 jobs offline, **kill the app**, relaunch offline: jobs and files still there.
- [ ] Go online and **kill during `sending`**: on relaunch the job is recovered (pending if the
      server is idempotent, otherwise failed "interrupted"); the server has exactly one record.
- [ ] Kill right after the response arrived: relaunch applies the saved response without a
      second request (check server logs). The row was still `sending`.
- [ ] `apply()` throws after `saveResponse`: the job is `failed` / `apply`, the response is
      still on disk, and no second POST was made. Retry reapplies that response. It does not
      go back out on the network. See below.
- [ ] Update the app (new build) with jobs queued: the v1 → v2 migration keeps them and
      backfills `idempotency_key`; relative file paths still resolve.
- [ ] Two devices edit one row offline, then reconnect in either order: the policy's winner
      is the row that remains, and each device sent a distinct Idempotency-Key.
- [ ] One device edits, the other deletes: the default keeps the tombstone. A table set to
      `edit-wins` clears `deleted_at` on the server.
- [ ] `ask-user`: the card offers Keep mine / Take theirs and does not resend on its own.
      Keep mine uses a new key and `If-Match` of the returned `version`.

### If `apply()` throws after `saveResponse`

The request already succeeded. `response` is on disk. The processor catches the throw
separately from send failures and marks the job `failed` with code `apply`. It does not call
`classifyError` on it, so a `TypeError` thrown by your cache write is not treated as
`network` and does not stop the queue or schedule a POST.

Nothing retries automatically. The next flush will not pick a `failed` job. The user taps
**Retry**: `manualRetry` sets `pending` and leaves `response` in place, and `processJob` applies
that saved response instead of calling `send`. The server sees no second request.

A crash inside `apply` is different, because the `catch` never ran. The row is still
`sending` and `response` is set. On the next launch, recovery moves it to `pending` and the
flush applies the saved response with no tap. Both paths keep the "response first" rule: the
POST happened once.

## Real device

- [ ] Airplane mode on / off on a physical iPhone and Android phone.
- [ ] Captive portal / Wi-Fi with no internet (`isInternetReachable === false`).
- [ ] Background the app offline, reconnect, foreground: flush runs on `active`.
- [ ] VoiceOver / TalkBack announce offline and back online; Dynamic Type XXL doesn't clip.
