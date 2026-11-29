/** Runs with `bun test` (or jest with ts-jest / babel). No React Native needed: state.ts is pure. */
import { describe, expect, test } from "bun:test";
import {
  MAX_AUTO_ATTEMPTS,
  classifyError,
  codeForOutboxError,
  displayState,
  findCoalesceTarget,
  jobsToAdvance,
  manualRetry,
  markDone,
  markFailure,
  nextWakeAt,
  pickNext,
  recoverInterrupted,
  startSending,
  type OutboxJobState,
} from "./state";

const noJitter = () => 0.5; // backoff * 1.0

function job(overrides: Partial<OutboxJobState> = {}): OutboxJobState {
  return { status: "pending", attempts: 0, lastErrorCode: null, nextAttemptAt: null, createdAt: 0, updatedAt: 0, ...overrides };
}

describe("outbox state machine", () => {
  test("transient failure goes back to pending with backoff", () => {
    const sent = startSending(job(), 1_000);
    expect(sent.status).toBe("sending");
    expect(sent.attempts).toBe(1);
    const failed = markFailure(sent, "network", 1_000, noJitter);
    expect(failed.status).toBe("pending");
    expect(failed.nextAttemptAt).toBe(3_000);
  });

  test("transient failure fails after MAX_AUTO_ATTEMPTS", () => {
    const sent = job({ status: "sending", attempts: MAX_AUTO_ATTEMPTS });
    expect(markFailure(sent, "server", 0).status).toBe("failed");
  });

  test("rate limit and auth are never retried automatically", () => {
    const sent = startSending(job(), 0);
    expect(markFailure(sent, "rate_limited", 0).status).toBe("failed");
    expect(markFailure(sent, "auth", 0).status).toBe("failed");
  });

  test("manual retry resets the attempt budget", () => {
    const failed = job({ status: "failed", attempts: 3, lastErrorCode: "server" });
    const retried = manualRetry(failed, 5);
    expect(retried).toMatchObject({ status: "pending", attempts: 0, lastErrorCode: null });
    expect(manualRetry(job(), 5).status).toBe("pending"); // no-op on non-failed
  });

  test("a version conflict is not auto-retried and not cleared by Retry", () => {
    const sent = startSending(job(), 0);
    const failed = markFailure(sent, "conflict", 0);
    expect(failed.status).toBe("failed");
    expect(manualRetry(failed, 5)).toBe(failed);
    expect(displayState(failed)).toBe("conflict");
  });

  test("409 in_progress backs off and version_conflict does not", () => {
    const sent = startSending(job(), 1_000);
    expect(markFailure(sent, "in_progress", 1_000, noJitter).status).toBe("pending");
    expect(markFailure(sent, "conflict", 1_000).status).toBe("failed");
  });

  test("interrupted job is resent only when the server is idempotent", () => {
    const sending = job({ status: "sending", attempts: 1 });
    expect(recoverInterrupted(sending, 0, { serverIsIdempotent: true }).status).toBe("pending");
    expect(recoverInterrupted(sending, 0, { serverIsIdempotent: false })).toMatchObject({
      status: "failed",
      lastErrorCode: "interrupted",
    });
  });

  test("pickNext is single-flight and oldest first", () => {
    const a = job({ createdAt: 2 });
    const b = job({ createdAt: 1 });
    expect(pickNext([a, b], 0)).toBe(b);
    expect(pickNext([a, job({ status: "sending" })], 0)).toBeUndefined();
    expect(pickNext([job({ nextAttemptAt: 100 })], 50)).toBeUndefined();
    expect(nextWakeAt([job({ nextAttemptAt: 100 }), job({ nextAttemptAt: 40 })])).toBe(40);
  });

  test("done clears errors", () => {
    expect(markDone(job({ lastErrorCode: "network" }), 1)).toMatchObject({ status: "done", lastErrorCode: null });
  });

  test("classifyError", () => {
    expect(classifyError(new TypeError("Network request failed"))).toBe("network");
    expect(classifyError({ status: 429 })).toBe("rate_limited");
    expect(classifyError({ status: 503 })).toBe("unavailable");
    expect(classifyError({ status: 422 })).toBe("rejected");
    expect(classifyError({ status: 409 })).toBe("rejected");
    expect(classifyError({ status: 409, body: { error: "in_progress" } })).toBe("in_progress");
    expect(classifyError({ status: 409, body: '{"error":"in_progress"}' })).toBe("in_progress");
    expect(
      classifyError({ status: 409, body: { error: "version_conflict", record: { id: "1", version: 4 } } }),
    ).toBe("conflict");
    expect(classifyError({ status: 409, body: { error: "conflict" } })).toBe("rejected");
  });

  test("an apply error is not classified as a transport failure", () => {
    expect(codeForOutboxError("apply", new TypeError("cache blew up"))).toBe("apply");
    expect(codeForOutboxError("send", new TypeError("Network request failed"))).toBe("network");
    expect(codeForOutboxError("send", { status: 409, body: { error: "version_conflict", record: {} } })).toBe(
      "conflict",
    );
  });
});

describe("coalesce and base versions", () => {
  type Row = OutboxJobState & {
    id: string;
    entityType: string | null;
    entityId: string | null;
    baseVersion: number | null;
  };

  function row(overrides: Partial<Row> = {}): Row {
    return {
      id: "a",
      status: "pending",
      attempts: 0,
      lastErrorCode: null,
      nextAttemptAt: null,
      createdAt: 0,
      updatedAt: 0,
      entityType: "notes",
      entityId: "n1",
      baseVersion: 3,
      ...overrides,
    };
  }

  test("only an unsent pending job for the same row can be coalesced", () => {
    const pending = row();
    expect(findCoalesceTarget([pending], { entityType: "notes", entityId: "n1" })).toBe(pending);
    expect(findCoalesceTarget([row({ attempts: 1 })], { entityType: "notes", entityId: "n1" })).toBeUndefined();
    expect(findCoalesceTarget([row({ status: "sending" })], { entityType: "notes", entityId: "n1" })).toBeUndefined();
    expect(findCoalesceTarget([row({ status: "failed" })], { entityType: "notes", entityId: "n1" })).toBeUndefined();
    expect(findCoalesceTarget([pending], { entityType: "notes", entityId: "other" })).toBeUndefined();
    expect(findCoalesceTarget([pending], { entityType: null, entityId: null })).toBeUndefined();
  });

  test("a committed version advances only unsent jobs for that row", () => {
    const unsent = row({ id: "next", baseVersion: 3 });
    const sent = row({ id: "inflight", attempts: 1, baseVersion: 3 });
    const other = row({ id: "other", entityId: "n2", baseVersion: 1 });
    const advanced = jobsToAdvance([unsent, sent, other], { id: "done", entityType: "notes", entityId: "n1" }, 4);
    expect(advanced.map((job) => job.id)).toEqual(["next"]);
  });
});
