/** Runs with `bun test`. In-memory store, no server. */
import { describe, expect, test } from "bun:test";
import { withIdempotency, type IdempotencyRecord, type IdempotencyStore } from "./idempotency";

const KEY = "11111111-1111-4111-8111-111111111111";

function memoryStore(): IdempotencyStore {
  const rows = new Map<string, IdempotencyRecord>();
  const id = (userId: string, key: string) => `${userId}:${key}`;
  return {
    async reserve(userId, key, requestHash) {
      const rowId = id(userId, key);
      if (rows.has(rowId)) return false;
      rows.set(rowId, { requestHash, status: "in_progress" });
      return true;
    },
    async get(userId, key) {
      return rows.get(id(userId, key)) ?? null;
    },
    async complete(userId, key, status, body) {
      const row = rows.get(id(userId, key));
      if (!row) return;
      row.status = "completed";
      row.responseStatus = status;
      row.responseBody = body;
    },
    async release(userId, key) {
      rows.delete(id(userId, key));
    },
  };
}

function request(key: string | null): Request {
  const headers = new Headers();
  if (key) headers.set("Idempotency-Key", key);
  return new Request("https://app.test/api/notes", { method: "POST", headers });
}

function call(store: IdempotencyStore, key: string | null, fingerprint: string, handler: () => Promise<Response>) {
  return withIdempotency(request(key), { userId: "user-1", store, fingerprint }, handler);
}

describe("withIdempotency", () => {
  test("a missing key runs the handler every time", async () => {
    const store = memoryStore();
    let runs = 0;
    const handler = async () => {
      runs += 1;
      return Response.json({ ok: true }, { status: 201 });
    };
    await call(store, null, "same", handler);
    await call(store, null, "same", handler);
    expect(runs).toBe(2);
  });

  test("a key that is not a UUID is rejected", async () => {
    const response = await call(memoryStore(), "not-a-uuid", "body", async () => Response.json({ ok: true }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_idempotency_key" });
  });

  test("the same key and body replays the stored response and does not run again", async () => {
    const store = memoryStore();
    let runs = 0;
    const handler = async () => {
      runs += 1;
      return Response.json({ id: "note-1" }, { status: 201 });
    };
    const first = await call(store, KEY, "body", handler);
    const second = await call(store, KEY, "body", handler);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual({ id: "note-1" });
    expect(second.headers.get("Idempotent-Replayed")).toBe("true");
    expect(runs).toBe(1);
  });

  test("the same key with a different body is 422", async () => {
    const store = memoryStore();
    await call(store, KEY, "body-a", async () => Response.json({ ok: true }, { status: 201 }));
    const response = await call(store, KEY, "body-b", async () => Response.json({ ok: true }, { status: 201 }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "idempotency_key_reused" });
  });

  test("a key still in progress is a transient 409", async () => {
    const store = memoryStore();
    expect(await store.reserve("user-1", KEY, await sha("body"))).toBe(true);
    const response = await call(store, KEY, "body", async () => Response.json({ ok: true }));
    expect(response.status).toBe(409);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toEqual({ error: "in_progress" });
  });

  test("a 500 releases the key so the retry can run", async () => {
    const store = memoryStore();
    let runs = 0;
    const handler = async () => {
      runs += 1;
      return runs === 1 ? Response.json({ error: "boom" }, { status: 500 }) : Response.json({ ok: true }, { status: 201 });
    };
    expect((await call(store, KEY, "body", handler)).status).toBe(500);
    const retry = await call(store, KEY, "body", handler);
    expect(retry.status).toBe(201);
    expect(runs).toBe(2);
  });

  test("a version_conflict is stored and replayed, so the client must use a new key", async () => {
    const store = memoryStore();
    let runs = 0;
    const handler = async () => {
      runs += 1;
      return Response.json({ error: "version_conflict", record: { id: "n1", version: 4 } }, { status: 409 });
    };
    const first = await call(store, KEY, "body", handler);
    const second = await call(store, KEY, "body", handler);
    expect(first.status).toBe(409);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "version_conflict", record: { id: "n1", version: 4 } });
    expect(second.headers.get("Idempotent-Replayed")).toBe("true");
    expect(runs).toBe(1);
  });
});

async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
