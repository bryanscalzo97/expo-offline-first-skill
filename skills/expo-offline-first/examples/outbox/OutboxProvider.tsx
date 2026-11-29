/**
 * Durable outbox processor. Sends one job at a time while online: on start, on reconnect,
 * when the app returns to the foreground, and when a backoff timer expires.
 *
 *   <OutboxProvider send={send} apply={apply} conflictPolicies={policies} onDone={announceReady}>
 *
 * - `send` performs the network call. It MUST forward `idempotencyKey` as the
 *   `Idempotency-Key` header. Transient retries reuse the key. A version-conflict rebase
 *   passes a new one: the old key's stored response is the 409.
 * - `apply` writes the server result into local state (cache, DB, store). It may fail;
 *   the response is already on disk, so the next run applies it without calling the server.
 * - `conflictPolicies` is optional. Jobs with `entityType` use it when the server returns
 *   `version_conflict`. Omitted tables use last-write-wins by version. Jobs without an
 *   entity type never consult it.
 */
import { onlineManager } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import type { File } from "expo-file-system";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { keepMineBaseVersion, planConflict } from "../conflicts/plan";
import { isSyncRecord, type ConflictPolicies, type SyncRecord } from "../conflicts/schema";
import * as OutboxDb from "./outbox-db";
import type { OutboxJob } from "./outbox-db";
import {
  canCancel,
  canRetry,
  codeForOutboxError,
  findCoalesceTarget,
  httpErrorBody,
  jobsToAdvance,
  manualRetry,
  markDone,
  markFailure,
  nextWakeAt,
  pickNext,
  recoverInterrupted,
  startSending,
  versionFromResponse,
} from "./state";

/** Set to false if your server does not deduplicate on Idempotency-Key yet. */
const SERVER_IS_IDEMPOTENT = true;
/** Wake slightly after the backoff expires so pickNext() sees the job as due. */
const WAKE_SLACK_MS = 50;

export interface EnqueueInput {
  kind: string;
  payload: unknown;
  attachmentUri?: string;
  /** Table name for the conflict policy. Omit for creates and other one-shot jobs. */
  entityType?: string;
  /** Server id of the row. Omit until the server has assigned one. */
  entityId?: string;
  /** `version` the edit was based on. Sent as `If-Match`. */
  baseVersion?: number | null;
}

export type SendJob = (
  job: OutboxJob,
  context: { idempotencyKey: string; attachment: File | null },
) => Promise<unknown>;
export type ApplyResult = (job: OutboxJob, response: unknown) => Promise<void>;

interface OutboxContextValue {
  /** Jobs not yet done (waiting, sending, failed, or waiting on a conflict), oldest first. */
  jobs: OutboxJob[];
  enqueue: (input: EnqueueInput) => Promise<OutboxJob>;
  retry: (id: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  /** Policy asked the user, and they kept the queued write. New key, server version as the base. */
  keepMine: (id: string) => Promise<void>;
  /** Policy asked the user, and they took the server row. Applied locally, no second POST. */
  takeTheirs: (id: string) => Promise<void>;
}

const OutboxContext = createContext<OutboxContextValue | null>(null);

export function OutboxProvider({
  children,
  send,
  apply,
  onDone,
  conflictPolicies,
}: {
  children: ReactNode;
  send: SendJob;
  apply: ApplyResult;
  onDone?: (job: OutboxJob) => void;
  conflictPolicies?: ConflictPolicies;
}) {
  const [jobs, setJobs] = useState<OutboxJob[]>([]);
  const jobsRef = useRef<OutboxJob[]>([]);
  const loadedRef = useRef(false);
  const processingRef = useRef(false);
  const flushAgainRef = useRef(false);
  const wakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Automatic rebases already spent for a row id. A second conflict asks the user. */
  const rebasesRef = useRef(new Map<string, number>());
  const policiesRef = useRef(conflictPolicies);
  policiesRef.current = conflictPolicies;

  const commit = useCallback((next: OutboxJob[]) => {
    jobsRef.current = next;
    setJobs(next);
  }, []);

  /** Disk first, then React state: the DB is the source of truth. */
  const persist = useCallback(
    async (job: OutboxJob) => {
      await OutboxDb.saveJob(job);
      commit(jobsRef.current.map((item) => (item.id === job.id ? job : item)));
    },
    [commit],
  );

  const remove = useCallback(
    async (job: OutboxJob) => {
      await OutboxDb.deleteJob(job);
      rebasesRef.current.delete(job.id);
      commit(jobsRef.current.filter((item) => item.id !== job.id));
    },
    [commit],
  );

  const advanceQueuedBases = useCallback(
    async (committed: OutboxJob, response: unknown) => {
      const version = versionFromResponse(response);
      if (version === null) return;
      const targets = jobsToAdvance(jobsRef.current, committed, version);
      if (targets.length === 0) return;
      const now = Date.now();
      const updated = new Map<string, OutboxJob>();
      for (const job of targets) {
        const next = { ...job, baseVersion: version, updatedAt: now };
        await OutboxDb.saveJob(next);
        updated.set(job.id, next);
      }
      commit(jobsRef.current.map((job) => updated.get(job.id) ?? job));
    },
    [commit],
  );

  const finish = useCallback(
    async (job: OutboxJob, response: unknown) => {
      const done = markDone({ ...job, response }, Date.now());
      await persist(done);
      await advanceQueuedBases(done, response);
      await remove(done);
      onDone?.(done);
    },
    [advanceQueuedBases, onDone, persist, remove],
  );

  const acceptRemote = useCallback(
    async (job: OutboxJob, remote: SyncRecord) => {
      try {
        await OutboxDb.saveResponse(job.id, remote);
        const withResponse = { ...job, response: remote, conflictRecord: null };
        await apply(withResponse, remote);
        await finish(withResponse, remote);
      } catch (error) {
        console.error("Applying the server record failed:", error);
        const failed = markFailure(
          { ...job, response: remote, conflictRecord: null },
          codeForOutboxError("apply", error),
          Date.now(),
        );
        await persist(failed);
      }
    },
    [apply, finish, persist],
  );

  const rebase = useCallback(
    async (job: OutboxJob, baseVersion: number | null, payload: unknown) => {
      const next: OutboxJob = {
        ...job,
        idempotencyKey: randomUUID(),
        baseVersion,
        payload,
        status: "pending",
        attempts: 0,
        lastErrorCode: null,
        nextAttemptAt: null,
        response: null,
        conflictRecord: null,
        updatedAt: Date.now(),
      };
      rebasesRef.current.set(job.id, (rebasesRef.current.get(job.id) ?? 0) + 1);
      await persist(next);
    },
    [persist],
  );

  const processJob = useCallback(
    async (job: OutboxJob): Promise<"continue" | "stop"> => {
      const sending = startSending(job, Date.now());
      await persist(sending);

      const attachment = sending.attachment ? OutboxDb.attachmentFile(sending.attachment) : null;
      if (sending.attachment && !attachment) {
        await persist(markFailure(sending, "file_missing", Date.now()));
        return "continue";
      }

      let response = sending.response;
      if (response === null) {
        try {
          response = await send(sending, { idempotencyKey: sending.idempotencyKey, attachment });
          await OutboxDb.saveResponse(sending.id, response);
        } catch (error) {
          const code = codeForOutboxError("send", error);
          if (code === "conflict") {
            const action = planConflict({
              entityType: sending.entityType,
              payload: sending.payload,
              baseVersion: sending.baseVersion,
              body: httpErrorBody(error),
              policies: policiesRef.current,
              autoRebases: rebasesRef.current.get(sending.id) ?? 0,
            });
            if (action.type === "rebase") {
              await rebase(sending, action.baseVersion, action.payload);
              return "continue";
            }
            if (action.type === "accept-remote") {
              await acceptRemote(sending, action.remote);
              return "continue";
            }
            if (action.type === "ask-user") {
              const failed = markFailure(sending, "conflict", Date.now());
              await persist({ ...failed, conflictRecord: action.remote, response: null });
              return "continue";
            }
          }
          await persist(markFailure(sending, code, Date.now()));
          // Offline again: wait for the reconnect event instead of burning attempts.
          return code === "network" ? "stop" : "continue";
        }
      }

      const withResponse = { ...sending, response };
      try {
        await apply(withResponse, response);
      } catch (error) {
        // The POST already succeeded. Retry reapplies `response` and does not call the server.
        console.error("Applying outbox response failed:", error);
        await persist(markFailure(withResponse, codeForOutboxError("apply", error), Date.now()));
        return "continue";
      }
      await finish(withResponse, response);
      return "continue";
    },
    [acceptRemote, apply, finish, persist, rebase, send],
  );

  const flushRef = useRef<() => Promise<void>>(async () => {});

  const scheduleWake = useCallback(() => {
    if (wakeTimerRef.current) clearTimeout(wakeTimerRef.current);
    wakeTimerRef.current = null;
    const wakeAt = nextWakeAt(jobsRef.current);
    if (wakeAt === null) return;
    wakeTimerRef.current = setTimeout(() => void flushRef.current(), Math.max(0, wakeAt - Date.now()) + WAKE_SLACK_MS);
  }, []);

  /** Single-flight: a flush requested while one is running sets a flag and re-runs once. */
  const flush = useCallback(async () => {
    if (!loadedRef.current) return;
    if (processingRef.current) {
      flushAgainRef.current = true;
      return;
    }
    processingRef.current = true;
    try {
      do {
        flushAgainRef.current = false;
        while (onlineManager.isOnline()) {
          const next = pickNext(jobsRef.current, Date.now());
          if (!next) break;
          if ((await processJob(next)) === "stop") break;
        }
      } while (flushAgainRef.current && onlineManager.isOnline());
    } catch (error) {
      console.error("Outbox flush failed:", error);
    } finally {
      processingRef.current = false;
      scheduleWake();
    }
  }, [processJob, scheduleWake]);

  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  // Load, clean up, recover jobs interrupted by an app kill, then flush.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await OutboxDb.purge();
        const now = Date.now();
        const recovered: OutboxJob[] = [];
        for (const job of await OutboxDb.listJobs()) {
          if (job.status !== "sending") {
            recovered.push(job);
            continue;
          }
          // Response already on disk: finishing it is free. Otherwise it depends on the server.
          const next =
            job.response !== null
              ? { ...job, status: "pending" as const, nextAttemptAt: null, updatedAt: now }
              : recoverInterrupted(job, now, { serverIsIdempotent: SERVER_IS_IDEMPOTENT });
          await OutboxDb.saveJob(next);
          recovered.push(next);
        }
        if (!cancelled) commit(recovered);
      } catch (error) {
        console.error("Loading the outbox failed:", error);
      } finally {
        loadedRef.current = true;
      }
      if (!cancelled) void flushRef.current();
    })();
    return () => {
      cancelled = true;
    };
  }, [commit]);

  // Triggers: reconnect and foreground.
  useEffect(() => {
    const unsubscribeOnline = onlineManager.subscribe((online) => {
      if (online) void flushRef.current();
    });
    const appState = AppState.addEventListener("change", (status) => {
      if (status === "active") void flushRef.current();
    });
    return () => {
      unsubscribeOnline();
      appState.remove();
      if (wakeTimerRef.current) clearTimeout(wakeTimerRef.current);
    };
  }, []);

  const enqueue = useCallback<OutboxContextValue["enqueue"]>(
    async (input) => {
      const entityType = input.entityType ?? null;
      const entityId = input.entityId ?? null;
      const existing = findCoalesceTarget(jobsRef.current, { entityType, entityId });
      if (existing) {
        const attachment = input.attachmentUri
          ? OutboxDb.copyAttachment(existing.id, input.attachmentUri)
          : existing.attachment;
        if (input.attachmentUri && existing.attachment && existing.attachment !== attachment) {
          OutboxDb.deleteAttachment(existing.attachment);
        }
        const job: OutboxJob = {
          ...existing,
          kind: input.kind,
          payload: input.payload,
          attachment,
          baseVersion: typeof input.baseVersion === "number" ? input.baseVersion : existing.baseVersion,
          updatedAt: Date.now(),
        };
        await persist(job);
        void flushRef.current();
        return job;
      }

      const id = randomUUID();
      // Copy the file BEFORE inserting the row: a row must never point at a file that isn't there.
      const attachment = input.attachmentUri ? OutboxDb.copyAttachment(id, input.attachmentUri) : null;
      const now = Date.now();
      const job: OutboxJob = {
        id,
        idempotencyKey: id,
        kind: input.kind,
        payload: input.payload,
        attachment,
        response: null,
        status: "pending",
        attempts: 0,
        lastErrorCode: null,
        nextAttemptAt: null,
        createdAt: now,
        updatedAt: now,
        entityType,
        entityId,
        baseVersion: input.baseVersion ?? null,
        conflictRecord: null,
      };
      await OutboxDb.insertJob(job);
      commit([...jobsRef.current, job]);
      void flushRef.current();
      return job;
    },
    [commit, persist],
  );

  const retry = useCallback(
    async (id: string) => {
      const job = jobsRef.current.find((item) => item.id === id);
      if (!job || !canRetry(job)) return;
      await persist(manualRetry(job, Date.now()));
      void flushRef.current();
    },
    [persist],
  );

  const cancel = useCallback(
    async (id: string) => {
      const job = jobsRef.current.find((item) => item.id === id);
      if (!job || !canCancel(job)) return;
      await remove(job);
    },
    [remove],
  );

  const keepMine = useCallback(
    async (id: string) => {
      const job = jobsRef.current.find((item) => item.id === id);
      if (!job || job.lastErrorCode !== "conflict" || !isSyncRecord(job.conflictRecord)) return;
      await rebase(job, keepMineBaseVersion(job.conflictRecord, job.baseVersion), job.payload);
      void flushRef.current();
    },
    [rebase],
  );

  const takeTheirs = useCallback(
    async (id: string) => {
      const job = jobsRef.current.find((item) => item.id === id);
      if (!job || job.lastErrorCode !== "conflict" || !isSyncRecord(job.conflictRecord)) return;
      await acceptRemote(job, job.conflictRecord);
    },
    [acceptRemote],
  );

  const value = useMemo(
    () => ({ jobs, enqueue, retry, cancel, keepMine, takeTheirs }),
    [jobs, enqueue, retry, cancel, keepMine, takeTheirs],
  );
  return <OutboxContext.Provider value={value}>{children}</OutboxContext.Provider>;
}

export function useOutbox(): OutboxContextValue {
  const value = use(OutboxContext);
  if (!value) throw new Error("useOutbox must be used inside <OutboxProvider>");
  return value;
}
