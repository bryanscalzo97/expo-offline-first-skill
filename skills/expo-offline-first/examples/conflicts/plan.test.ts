/** Runs with `bun test`. */
import { describe, expect, test } from "bun:test";
import { conflictRecordFromBody, keepMineBaseVersion, planConflict } from "./plan";
import type { SyncRecord } from "./schema";

const remote: SyncRecord = { id: "n1", version: 5, updated_at: 1_000, deleted_at: null, title: "server" };
const body = { error: "version_conflict", record: remote };

describe("planConflict", () => {
  test("local wins rebases onto the server version and keeps the queued payload", () => {
    const payload = { title: "phone", updated_at: 2_000, version: 5 };
    const plan = planConflict({
      entityType: "notes",
      payload,
      baseVersion: 4,
      body,
      autoRebases: 0,
    });
    expect(plan).toEqual({ type: "rebase", remote, baseVersion: 5, payload });
  });

  test("remote wins accepts the server row and does not resend", () => {
    const plan = planConflict({
      entityType: "notes",
      payload: { title: "phone", updated_at: 100, version: 4 },
      baseVersion: 4,
      body,
      autoRebases: 0,
    });
    expect(plan).toEqual({ type: "accept-remote", remote });
  });

  test("a second automatic rebase asks the user instead of looping", () => {
    const plan = planConflict({
      entityType: "notes",
      payload: { title: "phone", updated_at: 9_000, version: 8 },
      baseVersion: 5,
      body,
      autoRebases: 1,
    });
    expect(plan).toEqual({ type: "ask-user", remote });
  });

  test("ask-user asks even when the local edit is newer", () => {
    const plan = planConflict({
      entityType: "notes",
      payload: { title: "phone", updated_at: 9_000, version: 9 },
      baseVersion: 4,
      body,
      policies: { notes: { onEdit: "ask-user" } },
      autoRebases: 0,
    });
    expect(plan.type).toBe("ask-user");
  });

  test("a merge rebases with the merged fields and the server version", () => {
    const plan = planConflict({
      entityType: "contacts",
      payload: { title: "mine", phone: "111", version: 5 },
      baseVersion: 4,
      body: { error: "version_conflict", record: { ...remote, phone: "222" } },
      policies: { contacts: { onEdit: "merge", fields: { phone: "local" } } },
      autoRebases: 0,
    });
    expect(plan.type).toBe("rebase");
    if (plan.type !== "rebase") return;
    expect(plan.baseVersion).toBe(5);
    expect(plan.payload).toEqual({ title: "server", phone: "111" });
  });

  test("a job with no table, or a body with no record, is unresolved", () => {
    expect(
      planConflict({ entityType: null, payload: {}, baseVersion: 1, body, autoRebases: 0 }).type,
    ).toBe("unresolved");
    expect(
      planConflict({
        entityType: "notes",
        payload: {},
        baseVersion: 1,
        body: { error: "in_progress" },
        autoRebases: 0,
      }).type,
    ).toBe("unresolved");
    expect(conflictRecordFromBody({ error: "version_conflict" })).toBeNull();
  });
});

describe("reconnect order", () => {
  const phone = { title: "from phone", updated_at: 2_000 };
  const tablet = { title: "from tablet", updated_at: 1_000 };

  test("the later edit wins whichever device syncs second", () => {
    // Tablet already landed: server version is base + 1, and its edit time was kept.
    const phoneSecond = planConflict({
      entityType: "notes",
      payload: phone,
      baseVersion: 3,
      body: {
        error: "version_conflict",
        record: { id: "n1", version: 4, updated_at: 1_000, deleted_at: null, ...tablet },
      },
      autoRebases: 0,
    });
    expect(phoneSecond.type).toBe("rebase");

    const tabletSecond = planConflict({
      entityType: "notes",
      payload: tablet,
      baseVersion: 3,
      body: {
        error: "version_conflict",
        record: { id: "n1", version: 4, updated_at: 2_000, deleted_at: null, ...phone },
      },
      autoRebases: 0,
    });
    expect(tabletSecond.type).toBe("accept-remote");
  });

  test("a row that has moved two generations beats a skewed clock", () => {
    const plan = planConflict({
      entityType: "notes",
      payload: { title: "offline", updated_at: 9_000 },
      baseVersion: 3,
      body: {
        error: "version_conflict",
        record: { id: "n1", version: 6, updated_at: 1_000, deleted_at: null, title: "committed twice" },
      },
      autoRebases: 0,
    });
    expect(plan.type).toBe("accept-remote");
  });
});

describe("keepMineBaseVersion", () => {
  test("cites the server version the conflict reported", () => {
    expect(keepMineBaseVersion(remote, 4)).toBe(5);
    expect(keepMineBaseVersion({ title: "no version" }, 4)).toBe(4);
  });
});
