import { readdir, rm } from "node:fs/promises";
import path from "node:path";

import { ensurePrivateDirectory, readJsonIfPresent, writeJsonAtomically } from "../sessions/atomic-json.ts";
import { MAX_UPLOAD_BYTES } from "../shared-upload/types.ts";
import type { DeliveryFailure, DeliveryResult } from "./prepare.ts";

export type TurnDeliveries = {
  turnId: string;
  promptId?: string;
  promptIndex?: number;
  deliveries: DeliveryResult[];
  createdAtMs: number;
};
type SessionDeliveries = { records: TurnDeliveries[]; pendingFeedback: DeliveryResult[] };
type AvailableDelivery = Extract<DeliveryResult, { status: "available" }>;
const FAILURES = new Set<DeliveryFailure>([
  "interrupted", "too_many", "invalid_path", "outside_root", "not_file", "sensitive_file",
  "too_large", "file_changed", "unavailable", "upload_failed",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Private per-session JSON is the source of truth; the attachment index is rebuilt on startup. */
export class DeliveryStore {
  readonly #directory: string;
  readonly #sessions = new Map<string, SessionDeliveries>();
  readonly #available = new Map<string, { sessionId: string; delivery: AvailableDelivery }>();
  readonly #chains = new Map<string, Promise<void>>();
  readonly #deleted = new Set<string>();

  private constructor(directory: string) { this.#directory = directory; }

  static async open(stateDir: string): Promise<DeliveryStore> {
    const directory = path.join(stateDir, "deliveries");
    await ensurePrivateDirectory(directory);
    const store = new DeliveryStore(directory);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const sessionId = entry.name.slice(0, -5);
      store.#file(sessionId);
      const value = await readJsonIfPresent(path.join(directory, entry.name));
      store.#publish(sessionId, parseSession(value, sessionId));
    }
    return store;
  }

  saveTurnDeliveries(sessionId: string, record: TurnDeliveries): Promise<void> {
    const copy = structuredClone(record);
    return this.#mutate(sessionId, (state) => {
      const existing = state.records.findIndex((item) => item.turnId === copy.turnId);
      if (existing < 0) state.records.push(copy);
      else state.records[existing] = copy;
      state.pendingFeedback = structuredClone(copy.deliveries);
    });
  }

  getPendingFeedback(sessionId: string): DeliveryResult[] {
    return structuredClone(this.#sessions.get(sessionId)?.pendingFeedback ?? []);
  }

  /** An expected snapshot prevents an older send from consuming a newer turn's feedback. */
  clearPendingFeedback(sessionId: string, expected?: readonly DeliveryResult[]): Promise<void> {
    return this.#mutate(sessionId, (state) => {
      if (expected && JSON.stringify(expected) !== JSON.stringify(state.pendingFeedback)) return;
      state.pendingFeedback = [];
    });
  }

  deliveriesForSession(sessionId: string): TurnDeliveries[] {
    return structuredClone(this.#sessions.get(sessionId)?.records ?? []);
  }

  findAvailable(attachmentId: string): AvailableDelivery | null {
    return structuredClone(this.#available.get(attachmentId)?.delivery ?? null);
  }

  clearAfterRewind(sessionId: string, targetPromptIndex: number): Promise<void> {
    return this.#mutate(sessionId, (state) => {
      const lastUnindexed = state.records.findLastIndex((record) => record.promptIndex === undefined);
      state.records = state.records.filter((record, index) => record.promptIndex === undefined
        ? index !== lastUnindexed : record.promptIndex < targetPromptIndex);
      state.pendingFeedback = [];
    });
  }

  deleteSession(sessionId: string): Promise<void> {
    const file = this.#file(sessionId);
    this.#deleted.add(sessionId);
    return this.#queue(sessionId, async () => {
      await rm(file, { force: true });
      this.#publish(sessionId, { records: [], pendingFeedback: [] });
      this.#sessions.delete(sessionId);
    });
  }

  async drain(): Promise<void> { await Promise.all(this.#chains.values()); }

  #mutate(sessionId: string, change: (state: SessionDeliveries) => void): Promise<void> {
    const file = this.#file(sessionId);
    return this.#queue(sessionId, async () => {
      if (this.#deleted.has(sessionId)) return;
      const next = structuredClone(this.#sessions.get(sessionId) ?? { records: [], pendingFeedback: [] });
      change(next);
      await writeJsonAtomically(file, { version: 1, ...next });
      this.#publish(sessionId, next);
    });
  }

  #queue(sessionId: string, work: () => Promise<void>): Promise<void> {
    const next = (this.#chains.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(work);
    this.#chains.set(sessionId, next);
    void next.finally(() => {
      if (this.#chains.get(sessionId) === next) this.#chains.delete(sessionId);
    }).catch(() => {});
    return next;
  }

  #publish(sessionId: string, state: SessionDeliveries): void {
    for (const [id, indexed] of this.#available) {
      if (indexed.sessionId === sessionId) this.#available.delete(id);
    }
    this.#sessions.set(sessionId, state);
    for (const record of state.records) for (const delivery of record.deliveries) {
      if (delivery.status === "available") this.#available.set(delivery.attachmentId, { sessionId, delivery });
    }
  }

  #file(sessionId: string): string {
    if (!/^[\w.-]+$/u.test(sessionId) || sessionId === "." || sessionId === "..") {
      throw new Error("Invalid delivery session id.");
    }
    return path.join(this.#directory, `${sessionId}.json`);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function integer(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }

function parseResults(value: unknown, sessionId: string): DeliveryResult[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): DeliveryResult[] => {
    if (!object(item) || typeof item.path !== "string" || typeof item.name !== "string" ||
      (item.directory !== undefined && typeof item.directory !== "string")) return [];
    const base = { path: item.path, name: item.name, ...(typeof item.directory === "string" ? { directory: item.directory } : {}) };
    if (item.status === "failed" && FAILURES.has(item.reason as DeliveryFailure)) {
      return [{ ...base, status: "failed", reason: item.reason as DeliveryFailure }];
    }
    if (item.status !== "available" || typeof item.attachmentId !== "string" || !UUID.test(item.attachmentId) ||
      !integer(item.size) || item.size > MAX_UPLOAD_BYTES || !integer(item.expiresAtMs) ||
      !object(item.binding) || item.binding.caller !== "grok" || typeof item.binding.projectId !== "string" ||
      !item.binding.projectId || item.binding.sessionId !== sessionId) return [];
    return [{ ...base, status: "available", attachmentId: item.attachmentId, size: item.size, expiresAtMs: item.expiresAtMs,
      binding: { caller: "grok", projectId: item.binding.projectId, sessionId } }];
  });
}
function parseSession(value: unknown, sessionId: string): SessionDeliveries {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.records)) {
    throw new Error("Invalid delivery state file.");
  }
  const records = value.records.flatMap((record): TurnDeliveries[] => {
    if (!object(record) || typeof record.turnId !== "string" || !integer(record.createdAtMs) ||
      (record.promptId !== undefined && typeof record.promptId !== "string") ||
      (record.promptIndex !== undefined && !integer(record.promptIndex))) return [];
    return [{ turnId: record.turnId, createdAtMs: record.createdAtMs, deliveries: parseResults(record.deliveries, sessionId),
      ...(typeof record.promptId === "string" ? { promptId: record.promptId } : {}),
      ...(integer(record.promptIndex) ? { promptIndex: record.promptIndex } : {}) }];
  });
  return { records, pendingFeedback: parseResults(value.pendingFeedback, sessionId) };
}
