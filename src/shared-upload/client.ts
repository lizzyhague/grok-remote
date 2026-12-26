import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  request as httpRequest,
  type IncomingMessage,
} from "node:http";

import { resolveSharedUploadSocket } from "./paths.ts";
import {
  type AttachmentBinding,
  type AttachmentLease,
  type PublicAttachment,
  SharedUploadError,
  type UploadTicket,
} from "./types.ts";

const MAX_RESPONSE_BYTES = 1_048_576;

/** Thin Unix-socket client for the shared ai-remote upload service. */
export class SharedUploadClient {
  readonly #socketPath: string;

  constructor(socketPath = resolveSharedUploadSocket()) {
    this.#socketPath = socketPath;
  }

  createTicket(input: AttachmentBinding & {
    originalName: string;
    declaredMime: string;
    expectedSize: number;
  }, signal?: AbortSignal): Promise<UploadTicket> {
    return this.#jsonRequest<UploadTicket>("POST", "/v1/tickets", input, signal);
  }

  async upload(
    ticket: string,
    contentLength: number,
    source: IncomingMessage,
  ): Promise<PublicAttachment> {
    const response = await this.#streamRequest<{ attachment: PublicAttachment }>(
      "/v1/uploads",
      ticket,
      contentLength,
      source,
    );
    return response.attachment;
  }

  async uploadStream(
    ticket: string,
    contentLength: number,
    source: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<PublicAttachment> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const input = Readable.from(source);
      let sent = false;
      let result: PublicAttachment | undefined;
      const finish = () => { if (sent && result) resolve(result); };
      const request = httpRequest({
        socketPath: this.#socketPath, path: "/v1/uploads", method: "POST", ...(signal ? { signal } : {}),
        headers: {
          "content-type": "application/octet-stream", "content-length": contentLength,
          "x-upload-ticket": ticket,
        },
      }, (response) => {
        void collectResponse<{ attachment: PublicAttachment }>(response).then((value) => {
          if (!value.attachment || typeof value.attachment.id !== "string" || !value.attachment.id) {
            input.destroy(); request.destroy();
            reject(new SharedUploadError("invalid_response", "The shared upload service returned an invalid response.", 502));
            return;
          }
          result = value.attachment;
          finish();
        }, (error: unknown) => { input.destroy(); request.destroy(); reject(error); });
      });
      request.once("error", (error) => { input.destroy(); reject(error); });
      request.setTimeout(30_000, () => request.destroy(new Error("The shared upload service request timed out.")));
      void pipeline(input, request, signal ? { signal } : {}).then(() => { sent = true; finish(); }, reject);
    });
  }

  getContent(binding: AttachmentBinding, attachmentId: string, signal?: AbortSignal): Promise<IncomingMessage> {
    const body = Buffer.from(JSON.stringify(binding));
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        socketPath: this.#socketPath,
        path: `/v1/attachments/${encodeURIComponent(attachmentId)}/content`, method: "POST",
        ...(signal ? { signal } : {}),
        headers: { "content-type": "application/json", "content-length": body.byteLength },
      }, (response) => {
        if ((response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 300) resolve(response);
        else void collectResponse(response).then(() => reject(
          new SharedUploadError("invalid_response", "The shared upload service returned an invalid response.", 502),
        ), reject);
      });
      request.once("error", (error) => reject(signal?.aborted ? signal.reason : connectionError(error)));
      request.setTimeout(30_000, () => request.destroy(new Error("The shared upload service request timed out.")));
      request.end(body);
    });
  }

  async createLease(
    binding: AttachmentBinding,
    ownerId: string,
    attachmentIds: string[],
  ): Promise<AttachmentLease> {
    const response = await this.#jsonRequest<{ lease: AttachmentLease }>(
      "POST",
      "/v1/leases",
      { ...binding, ownerId, attachmentIds },
    );
    return response.lease;
  }

  renewLease(leaseId: string, ownerId: string): Promise<{ leaseId: string; expiresAtMs: number }> {
    return this.#jsonRequest("POST", `/v1/leases/${encodeURIComponent(leaseId)}/renew`, { ownerId });
  }

  async releaseLease(leaseId: string, ownerId: string): Promise<void> {
    await this.#jsonRequest("POST", `/v1/leases/${encodeURIComponent(leaseId)}/release`, { ownerId });
  }

  #jsonRequest<Result>(method: string, route: string, value: unknown, signal?: AbortSignal): Promise<Result> {
    const body = value === undefined ? null : Buffer.from(JSON.stringify(value));
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        socketPath: this.#socketPath,
        ...(signal ? { signal } : {}),
        path: route,
        method,
        headers: body
          ? { "content-type": "application/json", "content-length": body.byteLength }
          : undefined,
      }, (response) => void collectResponse<Result>(response).then(resolve, reject));
      request.once("error", (error) => reject(signal?.aborted ? signal.reason : connectionError(error)));
      request.setTimeout(30_000, () => request.destroy(new Error("The shared upload service request timed out.")));
      request.end(body ?? undefined);
    });
  }

  #streamRequest<Result>(
    route: string,
    ticket: string,
    contentLength: number,
    source: IncomingMessage,
  ): Promise<Result> {
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        socketPath: this.#socketPath,
        path: route,
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": contentLength,
          "x-upload-ticket": ticket,
        },
      }, (response) => void collectResponse<Result>(response).then(resolve, reject));
      request.once("error", (error) => reject(connectionError(error)));
      source.once("aborted", () => request.destroy(new Error("The browser aborted the upload.")));
      source.once("error", (error) => request.destroy(error));
      source.pipe(request);
    });
  }
}

async function collectResponse<Result>(response: IncomingMessage): Promise<Result> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const raw of response) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    length += chunk.byteLength;
    if (length > MAX_RESPONSE_BYTES) {
      throw new SharedUploadError("response_too_large", "The shared upload service returned an oversized response.", 502);
    }
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SharedUploadError("invalid_response", "The shared upload service returned an invalid response.", 502);
  }
  const object = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
  if ((response.statusCode ?? 500) >= 400) {
    const error = object?.error && typeof object.error === "object"
      ? object.error as Record<string, unknown>
      : null;
    throw new SharedUploadError(
      typeof error?.code === "string" ? error.code : "upload_service_error",
      typeof error?.message === "string" ? error.message : "The shared upload service rejected the request.",
      response.statusCode ?? 502,
    );
  }
  if (!object) {
    throw new SharedUploadError("invalid_response", "The shared upload service returned an invalid response.", 502);
  }
  return object as Result;
}

function connectionError(error: Error): SharedUploadError {
  console.error(`Could not connect to the shared upload service: ${error.message}`);
  return new SharedUploadError(
    "upload_service_unavailable",
    "The shared upload service is temporarily unavailable.",
    503,
  );
}
