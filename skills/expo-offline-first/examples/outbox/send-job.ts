/**
 * Example `send` for <OutboxProvider>: multipart upload with an Idempotency-Key.
 * Throw an error carrying `status` and the parsed `body` so classifyError() can tell
 * 409 `in_progress` (retry the same key) from 409 `version_conflict` (do not).
 */
import type { SendJob } from "./OutboxProvider";

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "";

export class HttpError extends Error {
  readonly body: unknown;

  constructor(
    readonly status: number,
    message: string,
    body?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
    this.body = body;
  }
}

export const sendJob: SendJob = async (job, { idempotencyKey, attachment }) => {
  const body = new FormData();
  body.append("payload", JSON.stringify(job.payload));
  if (attachment) {
    // React Native's FormData file part: { uri, name, type }. (expo-file-system's File also
    // implements Blob in SDK 54+, but this form works with every RN networking stack.)
    body.append("file", {
      uri: attachment.uri,
      name: attachment.name,
      type: attachment.type || "application/octet-stream",
    } as unknown as Blob);
  }

  // If-Match is the base version, kept out of the body so the idempotency fingerprint stays
  // the user payload. A version conflict spends this key; the rebase sends a new one.
  const headers: Record<string, string> = { "Idempotency-Key": idempotencyKey };
  if (typeof job.baseVersion === "number") headers["If-Match"] = String(job.baseVersion);

  const response = await fetch(`${API_URL}/api/jobs/${job.kind}`, {
    method: "POST",
    headers,
    body,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new HttpError(response.status, text, responseBody(text));
  }
  return response.json();
};

function responseBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
