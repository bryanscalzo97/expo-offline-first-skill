/** Runs with `bun test`. resolve.ts is pure. */
import { describe, expect, test } from "bun:test";
import { resolveConflict, type ConflictResolution } from "./resolve";
import type { ConflictPolicies, SyncRecord } from "./schema";

function record(overrides: SyncRecord): SyncRecord {
  return { version: 1, updated_at: 0, deleted_at: null, ...overrides };
}

function outcome(resolution: ConflictResolution): string {
  return resolution.outcome;
}

describe("last write wins by version", () => {
  test("a higher version wins over a later timestamp (clock skew)", () => {
    const staleClock = record({ version: 4, updated_at: 9_000, title: "offline edit" });
    const committed = record({ version: 5, updated_at: 1_000, title: "already saved" });
    expect(outcome(resolveConflict(staleClock, committed, "notes"))).toBe("apply-remote");
    expect(outcome(resolveConflict(committed, staleClock, "notes"))).toBe("apply-local");
  });

  test("equal versions fall back to updated_at", () => {
    const later = record({ version: 7, updated_at: 2_000, title: "later" });
    const earlier = record({ version: 7, updated_at: 1_000, title: "earlier" });
    expect(outcome(resolveConflict(later, earlier, "notes"))).toBe("apply-local");
    expect(outcome(resolveConflict(earlier, later, "notes"))).toBe("apply-remote");
  });

  test("a tie applies the server row so devices converge", () => {
    const same = record({ version: 3, updated_at: 100, title: "same" });
    expect(outcome(resolveConflict(same, { ...same, title: "server copy" }, "notes"))).toBe("apply-remote");
  });

  test("missing versions fall back to updated_at", () => {
    const local = record({ version: null, updated_at: "2026-11-02T00:00:00.000Z", title: "local" });
    const remote = record({ version: null, updated_at: "2026-11-01T00:00:00.000Z", title: "remote" });
    expect(outcome(resolveConflict(local, remote, "notes"))).toBe("apply-local");
  });
});

describe("two devices, either reconnect order", () => {
  const phone = record({ version: 3, updated_at: 2_000, title: "from phone" });
  const tablet = record({ version: 3, updated_at: 1_000, title: "from tablet" });

  test("the later edit survives whichever device reaches the server first", () => {
    // Phone syncs second: its write is local, the tablet's row is already on the server.
    expect(resolveConflict(phone, tablet, "notes")).toEqual({ outcome: "apply-local" });
    // Tablet syncs second: the phone's row is the server record, so the tablet drops its edit.
    expect(resolveConflict(tablet, phone, "notes")).toEqual({ outcome: "apply-remote" });
  });
});

describe("edit vs delete", () => {
  const edit = record({ version: 4, updated_at: 5_000, deleted_at: null, title: "still writing" });
  const deletion = record({ version: 4, updated_at: 1_000, deleted_at: 1_000, title: "still writing" });

  test("the delete wins by default, in either direction, even when the edit is later", () => {
    expect(outcome(resolveConflict(edit, deletion, "notes"))).toBe("apply-remote");
    expect(outcome(resolveConflict(deletion, edit, "notes"))).toBe("apply-local");
  });

  test("a table can let the edit win instead", () => {
    const policies: ConflictPolicies = { notes: { onEditVsDelete: "edit-wins" } };
    expect(outcome(resolveConflict(edit, deletion, "notes", policies))).toBe("apply-local");
    expect(outcome(resolveConflict(deletion, edit, "notes", policies))).toBe("apply-remote");
  });

  test("a table can ask the user", () => {
    const policies: ConflictPolicies = { notes: { onEditVsDelete: "ask-user" } };
    expect(outcome(resolveConflict(edit, deletion, "notes", policies))).toBe("needs-user");
  });
});

describe("per-table policy", () => {
  const local = record({ version: 2, updated_at: 100, title: "mine", phone: "111" });
  const remote = record({ version: 9, updated_at: 50, title: "theirs", phone: "222" });

  test("server-wins drops the local edit even when its timestamp is later", () => {
    const policies: ConflictPolicies = { invoices: { onEdit: "server-wins" } };
    expect(outcome(resolveConflict(local, remote, "invoices", policies))).toBe("apply-remote");
  });

  test("ask-user does not pick a winner", () => {
    const policies: ConflictPolicies = { invoices: { onEdit: "ask-user" } };
    expect(outcome(resolveConflict(local, remote, "invoices", policies))).toBe("needs-user");
  });

  test("field merge keeps the named side and last-write-wins for the rest", () => {
    const policies: ConflictPolicies = {
      contacts: { onEdit: "merge", fields: { phone: "local", title: "remote" } },
    };
    const resolution = resolveConflict(local, remote, "contacts", policies);
    expect(resolution.outcome).toBe("merged");
    if (resolution.outcome !== "merged") return;
    expect(resolution.record.phone).toBe("111");
    expect(resolution.record.title).toBe("theirs");
    // The resend cites the server version, it does not keep the client's counter.
    expect(resolution.record.version).toBe(9);
  });

  test("an unknown table uses last-write-wins", () => {
    expect(outcome(resolveConflict(local, remote, "notes", { invoices: { onEdit: "ask-user" } }))).toBe(
      "apply-remote",
    );
  });

  test("a custom resolver replaces the built-in rules", () => {
    const policies: ConflictPolicies = {
      notes: { resolve: () => ({ outcome: "apply-local" }) },
    };
    expect(outcome(resolveConflict(local, remote, "notes", policies))).toBe("apply-local");
  });

  test("a custom resolver that returns nothing usable asks the user", () => {
    const policies: ConflictPolicies = {
      notes: { resolve: () => ({ outcome: "merged" }) as ConflictResolution },
    };
    expect(outcome(resolveConflict(local, remote, "notes", policies))).toBe("needs-user");
  });
});
