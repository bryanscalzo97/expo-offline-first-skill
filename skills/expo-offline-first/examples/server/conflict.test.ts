/** Runs with `bun test`. */
import { describe, expect, test } from "bun:test";
import { applyVersionedUpdate, readBaseVersion, type VersionedRow, type VersionedStore } from "./conflict";

function memoryRows(): VersionedStore & { rows: Map<string, VersionedRow> } {
  const rows = new Map<string, VersionedRow>();
  return {
    rows,
    async get(_userId, id) {
      return rows.get(id) ?? null;
    },
    async save(_userId, row) {
      rows.set(row.id, row);
    },
  };
}

function seed(store: ReturnType<typeof memoryRows>, row?: Partial<VersionedRow>): VersionedRow {
  const stored: VersionedRow = {
    id: "n1",
    version: 3,
    updated_at: "2026-11-01T00:00:00.000Z",
    deleted_at: null,
    fields: { title: "original" },
    ...row,
  };
  store.rows.set(stored.id, stored);
  return stored;
}

const NOW = "2026-11-02T00:00:00.000Z";

describe("applyVersionedUpdate", () => {
  test("a matching base version increments, keeps the edit time, and ignores a client version", async () => {
    const store = memoryRows();
    seed(store);
    const result = await applyVersionedUpdate(store, {
      userId: "user-1",
      id: "n1",
      baseVersion: 3,
      patch: { title: "edited", version: 99, updated_at: 2_000 },
      now: () => NOW,
    });
    expect(result).toMatchObject({
      id: "n1",
      version: 4,
      updated_at: "2000",
      deleted_at: null,
      fields: { title: "edited" },
    });
  });

  test("missing updated_at falls back to server time", async () => {
    const store = memoryRows();
    seed(store);
    const result = await applyVersionedUpdate(store, {
      userId: "user-1",
      id: "n1",
      baseVersion: 3,
      patch: { title: "edited" },
      now: () => NOW,
    });
    expect(result).toMatchObject({ version: 4, updated_at: NOW });
  });

  test("a stale base version is 409 version_conflict with the current record", async () => {
    const store = memoryRows();
    seed(store, { version: 5, fields: { title: "theirs" } });
    const result = await applyVersionedUpdate(store, {
      userId: "user-1",
      id: "n1",
      baseVersion: 3,
      patch: { title: "mine" },
    });
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) return;
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({
      error: "version_conflict",
      record: {
        id: "n1",
        version: 5,
        updated_at: "2026-11-01T00:00:00.000Z",
        deleted_at: null,
        title: "theirs",
      },
    });
    expect(store.rows.get("n1")?.fields.title).toBe("theirs");
  });

  test("a missing base version conflicts, and an unknown id is 404", async () => {
    const store = memoryRows();
    seed(store);
    const missingBase = await applyVersionedUpdate(store, {
      userId: "user-1",
      id: "n1",
      baseVersion: null,
      patch: { title: "mine" },
    });
    expect(missingBase).toBeInstanceOf(Response);
    if (missingBase instanceof Response) expect((await missingBase.json()).error).toBe("version_conflict");

    const missingRow = await applyVersionedUpdate(store, {
      userId: "user-1",
      id: "gone",
      baseVersion: 1,
      patch: {},
    });
    expect(missingRow).toBeInstanceOf(Response);
    if (missingRow instanceof Response) expect(missingRow.status).toBe(404);
  });

  test("delete writes a tombstone and bumps the version", async () => {
    const store = memoryRows();
    seed(store);
    const result = await applyVersionedUpdate(store, {
      userId: "user-1",
      id: "n1",
      baseVersion: 3,
      patch: { deleted_at: "1999-01-01T00:00:00.000Z" },
      delete: true,
      now: () => NOW,
    });
    expect(result).toMatchObject({ version: 4, deleted_at: NOW, updated_at: NOW });
  });

  test("an update that cites the tombstone's version clears it", async () => {
    const store = memoryRows();
    seed(store, { version: 4, deleted_at: "2026-11-01T00:00:00.000Z" });
    const result = await applyVersionedUpdate(store, {
      userId: "user-1",
      id: "n1",
      baseVersion: 4,
      patch: { title: "restored" },
      now: () => NOW,
    });
    expect(result).toMatchObject({ version: 5, deleted_at: null, fields: { title: "restored" } });
  });
});

describe("readBaseVersion", () => {
  test("prefers If-Match, including a quoted token, then body.base_version", () => {
    const quoted = new Request("https://app.test/notes/n1", { headers: { "If-Match": 'W/"6"' } });
    expect(readBaseVersion(quoted, { base_version: 1 })).toBe(6);
    const plain = new Request("https://app.test/notes/n1", { headers: { "If-Match": "6" } });
    expect(readBaseVersion(plain, {})).toBe(6);
    const fromBody = new Request("https://app.test/notes/n1");
    expect(readBaseVersion(fromBody, { base_version: 2 })).toBe(2);
    expect(readBaseVersion(fromBody, {})).toBeNull();
    expect(readBaseVersion(fromBody, { base_version: 1.5 })).toBeNull();
  });
});
