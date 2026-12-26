import type { DeliveryStore } from "../deliveries/store.ts";
import { realpath } from "node:fs/promises";
import path from "node:path";

import type { ProjectCatalog } from "../projects/catalog.ts";
import { GrokSessionDisk } from "./disk.ts";
import type { AttachmentDisplayIndex } from "./attachment-index.ts";
import { parseActivePromptIndex, parseUpdatesJsonl, redactHistoryTurns, sliceTurnPage } from "./history.ts";
import {
  SessionLayoutStore,
  type LayoutOrigin,
} from "./layout-store.ts";
import { RemoteSessionStore } from "./store.ts";
import {
  PENDING_SESSION_PREFIX,
  type SessionPage,
  type SessionSummary,
  type SessionView,
  type TurnSnapshot,
} from "./types.ts";

export type { SessionPage, SessionSummary, SessionView };

export const TRASH_RETENTION_SECONDS = 30 * 24 * 60 * 60;
const PAGE_SIZE = 50;

export type SessionListOptions = {
  cursor?: string | null;
  view?: SessionView;
  searchTerm?: string | null;
};

export type SessionMutationResult = {
  succeeded: string[];
  failed: Array<{ sessionId: string; message: string }>;
};

export type TrashCleanupResult = {
  deleted: number;
  failed: Array<{ sessionId: string; message: string }>;
};

export type OpenedSession = {
  session: SessionSummary;
  tasks: TurnSnapshot[];
  older: TurnSnapshot[];
  activeTurnId: string | null;
  alwaysApprove: boolean;
  lastSeq: number;
  resumeAfterSeq: number;
};

export type SessionChangeEvent = {
  projectId: string;
  sessionIds: string[];
  change: "delete" | "create" | "update" | "archive" | "unarchive" | "trash" | "restore" | "mark" | "unmark";
};

export class SessionService {
  readonly #projects: ProjectCatalog;
  readonly #disk: GrokSessionDisk;
  readonly #store: RemoteSessionStore;
  readonly #layout: SessionLayoutStore;
  readonly #now: () => number;
  readonly #isRunning: (sessionId: string) => boolean;
  readonly #deliveryStore: DeliveryStore | null;
  readonly #attachmentIndex: AttachmentDisplayIndex | null;
  readonly #listeners = new Set<(event: SessionChangeEvent) => void>();
  #mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    projects: ProjectCatalog,
    disk: GrokSessionDisk,
    store: RemoteSessionStore,
    layout: SessionLayoutStore,
    options: {
      now?: () => number;
      isRunning?: (sessionId: string) => boolean;
      attachmentIndex?: AttachmentDisplayIndex;
      deliveryStore?: DeliveryStore;
    } = {},
  ) {
    this.#projects = projects;
    this.#disk = disk;
    this.#store = store;
    this.#layout = layout;
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
    this.#isRunning = options.isRunning ?? (() => false);
    this.#attachmentIndex = options.attachmentIndex ?? null;
    this.#deliveryStore = options.deliveryStore ?? null;
  }

  onChange(listener: (event: SessionChangeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async list(projectId: string, options: SessionListOptions = {}): Promise<SessionPage> {
    const project = await this.#projects.resolve(projectId);
    const view = options.view ?? "active";
    const search = options.searchTerm?.trim().toLowerCase() ?? "";
    const offset = decodeCursor(options.cursor ?? null);

    if (view === "trash") {
      return this.#listTrash(projectId, project.path, offset, search);
    }

    const fromDisk = await this.#disk.listForCwd(project.path);
    const markedIds = new Set(
      view === "active" ? this.#layout.listMarked().map((entry) => entry.sessionId) : [],
    );
    const sessions: SessionSummary[] = [];
    for (const record of fromDisk) {
      if (!await this.#isRemoteCreated(record.id)) continue;
      if (this.#layout.isTrashed(record.id)) continue;
      const archived = this.#layout.isArchived(record.id);
      if (view === "archived" ? !archived : archived) continue;
      if (view === "active" && markedIds.has(record.id)) continue;
      sessions.push(this.#toSummary(record, projectId, false));
    }

    const filtered = search
      ? sessions.filter((session) =>
        session.title.toLowerCase().includes(search) ||
        session.preview.toLowerCase().includes(search)
      )
      : sessions;
    filtered.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    const page = filtered.slice(offset, offset + PAGE_SIZE);
    const nextOffset = offset + page.length;
    return {
      sessions: page,
      marked: view === "active" ? await this.#listMarked(search) : [],
      nextCursor: nextOffset < filtered.length ? String(nextOffset) : null,
    };
  }

  async start(projectId: string): Promise<OpenedSession> {
    const project = await this.#projects.resolve(projectId);
    const meta = await this.#store.createPending(projectId);
    this.#emit({ projectId, sessionIds: [meta.id], change: "create" });
    return {
      session: pendingSummary(meta, project.name),
      tasks: [],
      older: [],
      activeTurnId: null,
      alwaysApprove: false,
      lastSeq: 0,
      resumeAfterSeq: 0,
    };
  }

  setMarked(projectId: string, sessionId: string, marked: boolean): Promise<SessionSummary> {
    return this.#serializeMutation(async () => {
      if (sessionId.startsWith(PENDING_SESSION_PREFIX)) {
        throw new Error("This session has not been saved and cannot be pinned.");
      }
      if (!marked) {
        await this.#layout.unmark(sessionId);
        this.#emit({ projectId, sessionIds: [sessionId], change: "unmark" });
        return this.#markedSummary(projectId, sessionId, false);
      }
      await this.#assertCanManage(projectId, sessionId);
      await this.#layout.mark(sessionId, projectId);
      this.#emit({ projectId, sessionIds: [sessionId], change: "mark" });
      return this.#markedSummary(projectId, sessionId, true);
    });
  }

  /**
   * Sidebar rename bypasses open(), while TurnRuntime.renameSession requires metadata. Create matching
   * metadata here for disk sessions that have never been opened in the web app.
   */
  async ensureMeta(projectId: string, sessionId: string): Promise<void> {
    if (sessionId.startsWith(PENDING_SESSION_PREFIX)) {
      throw new Error("This session has not been saved and cannot be renamed.");
    }
    const project = await this.#projects.resolve(projectId);
    const record = await this.#disk.read(sessionId);
    if (!record) {
      throw new Error("This session could not be found.");
    }
    await assertCwdBelongs(record.cwd, project.path);
    const existing = await this.#store.readMeta(sessionId);
    if (existing) {
      if (existing.projectId !== projectId) {
        throw new Error("This session does not belong to the current project.");
      }
      return;
    }
    await this.#writeMissingMeta(projectId, sessionId, record);
  }

  async open(projectId: string, sessionId: string): Promise<OpenedSession> {
    const project = await this.#projects.resolve(projectId);
    const meta = await this.#store.readMeta(sessionId);

    if (sessionId.startsWith(PENDING_SESSION_PREFIX)) {
      if (!meta || meta.projectId !== projectId) {
        throw new Error("The session does not exist or does not belong to this project.");
      }
      return {
        session: pendingSummary(meta, project.name),
        tasks: [],
        older: [],
        activeTurnId: null,
        alwaysApprove: meta.permissionMode === "always-approve",
        lastSeq: await this.#store.lastSeq(sessionId),
        resumeAfterSeq: await this.#resumeAfterSeq(sessionId),
      };
    }

    if (this.#layout.isTrashed(sessionId)) {
      throw new Error("This session is in trash. Restore it before opening it.");
    }

    const record = await this.#disk.read(sessionId);
    if (!record) {
      throw new Error("The session does not exist or does not belong to this project.");
    }
    await assertCwdBelongs(record.cwd, project.path);

    const [updates, rewindPoints] = await Promise.all([
      this.#disk.readUpdatesJsonl(sessionId),
      this.#disk.readRewindPointsJsonl(sessionId),
    ]);
    const attachmentRecords: Array<{
      messageId: string;
      attachments: Array<{ id: string; originalName: string; path: string }>;
    }> = [];
    let turns = parseUpdatesJsonl(updates, {
      activePromptIndex: parseActivePromptIndex(rewindPoints),
      attachmentRecords,
      deliveryRecords: this.#deliveryStore?.deliveriesForSession(sessionId) ?? [],
    });
    if (this.#attachmentIndex) {
      for (const entry of attachmentRecords) {
        await this.#attachmentIndex.register(sessionId, entry.messageId, entry.attachments);
      }
      const mappings = await this.#attachmentIndex.mappingsFor(sessionId);
      turns = redactHistoryTurns(turns, mappings);
    }
    const page = sliceTurnPage(turns);
    await this.#writeMissingMeta(projectId, sessionId, record);

    return {
      session: this.#toSummary(record, projectId, this.#layout.isMarked(sessionId)),
      ...page,
      activeTurnId: null,
      alwaysApprove: meta?.permissionMode === "always-approve",
      lastSeq: await this.#store.lastSeq(sessionId),
      resumeAfterSeq: await this.#resumeAfterSeq(sessionId),
    };
  }

  archive(projectId: string, sessionIds: string[]): Promise<SessionMutationResult> {
    return this.#mutateMany(projectId, sessionIds, "archive", async (resolvedProjectId, sessionId) => {
      if (this.#layout.isTrashed(sessionId)) {
        throw new Error("This session is already in trash.");
      }
      await this.#assertCanManage(resolvedProjectId, sessionId);
      await this.#layout.archive(sessionId, resolvedProjectId);
    });
  }

  unarchive(projectId: string, sessionIds: string[]): Promise<SessionMutationResult> {
    return this.#mutateMany(projectId, sessionIds, "unarchive", async (resolvedProjectId, sessionId) => {
      if (this.#layout.isTrashed(sessionId)) {
        throw new Error("This session is in trash. Restore it from trash.");
      }
      await this.#assertCanManage(resolvedProjectId, sessionId);
      await this.#layout.unarchive(sessionId);
    });
  }

  moveToTrash(
    projectId: string,
    sessionIds: string[],
    origin: LayoutOrigin,
  ): Promise<SessionMutationResult> {
    return this.#mutateMany(projectId, sessionIds, "trash", async (resolvedProjectId, sessionId) => {
      if (this.#layout.isTrashed(sessionId)) return;
      await this.#assertCanManage(resolvedProjectId, sessionId);
      await this.#layout.moveToTrash({
        sessionId,
        projectId: resolvedProjectId,
        deletedAt: this.#now(),
        origin,
      });
    });
  }

  restoreTrash(projectId: string, sessionIds: string[]): Promise<SessionMutationResult> {
    return this.#mutateMany(projectId, sessionIds, "restore", async (resolvedProjectId, sessionId) => {
      const entry = this.#layout.trashEntry(sessionId);
      if (!entry || entry.projectId !== resolvedProjectId) {
        throw new Error("This session is not in this project’s trash.");
      }
      await this.#assertCanManage(resolvedProjectId, sessionId);
      await this.#layout.restoreTrash(sessionId);
    });
  }

  deleteTrash(projectId: string, sessionIds: string[]): Promise<SessionMutationResult> {
    return this.#mutateMany(projectId, sessionIds, "delete", async (resolvedProjectId, sessionId) => {
      const entry = this.#layout.trashEntry(sessionId);
      if (!entry || entry.projectId !== resolvedProjectId) {
        throw new Error("Only sessions in trash can be permanently deleted.");
      }
      if (this.#isRunning(sessionId)) {
        throw new Error("A task is still running in this session, so it cannot be organized right now.");
      }
      await this.#permanentlyDelete(sessionId);
      await this.#layout.removeTrash(sessionId);
    });
  }

  async purgeExpired(): Promise<TrashCleanupResult> {
    const threshold = this.#now() - TRASH_RETENTION_SECONDS;
    const expiredIds = this.#layout.listTrash()
      .filter((entry) => entry.deletedAt <= threshold)
      .map((entry) => entry.sessionId);
    const result: TrashCleanupResult = { deleted: 0, failed: [] };
    for (const sessionId of expiredIds) {
      await this.#serializeMutation(async () => {
        const entry = this.#layout.trashEntry(sessionId);
        const currentThreshold = this.#now() - TRASH_RETENTION_SECONDS;
        if (!entry || entry.deletedAt > currentThreshold) return;
        try {
          await this.#permanentlyDelete(entry.sessionId);
          await this.#layout.removeTrash(entry.sessionId);
          result.deleted += 1;
          this.#emit({
            projectId: entry.projectId,
            sessionIds: [entry.sessionId],
            change: "delete",
          });
        } catch (error) {
          result.failed.push({
            sessionId: entry.sessionId,
            message: error instanceof Error ? error.message : "Deletion failed.",
          });
        }
      });
    }
    return result;
  }

  async discardUnboundPending(): Promise<number> {
    for (const meta of await this.#store.listMeta()) {
      if (meta.id.startsWith(PENDING_SESSION_PREFIX) && !meta.grokSessionId) {
        await this.#deliveryStore?.deleteSession(meta.id);
        await this.#attachmentIndex?.remove(meta.id);
      }
    }
    return this.#store.deleteUnboundPending();
  }

  async #listTrash(
    projectId: string,
    projectPath: string,
    offset: number,
    search: string,
  ): Promise<SessionPage> {
    const entries = this.#layout.listTrash(projectId)
      .sort((left, right) => right.deletedAt - left.deletedAt);
    const matched: SessionSummary[] = [];
    for (const entry of entries) {
      if (!await this.#isRemoteCreated(entry.sessionId)) continue;
      const record = await this.#disk.read(entry.sessionId);
      if (!record) continue;
      try {
        await assertCwdBelongs(record.cwd, projectPath);
      } catch {
        continue;
      }
      const summary: SessionSummary = {
        ...this.#toSummary(record, projectId, this.#layout.isMarked(entry.sessionId)),
        state: "idle",
        deletedAt: entry.deletedAt,
        purgeAt: entry.deletedAt + TRASH_RETENTION_SECONDS,
      };
      if (
        search &&
        !summary.title.toLowerCase().includes(search) &&
        !summary.preview.toLowerCase().includes(search)
      ) {
        continue;
      }
      matched.push(summary);
    }
    const page = matched.slice(offset, offset + PAGE_SIZE);
    const nextOffset = offset + page.length;
    return {
      sessions: page,
      marked: [],
      nextCursor: nextOffset < matched.length ? String(nextOffset) : null,
    };
  }

  async #listMarked(search: string): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = [];
    for (const entry of this.#layout.listMarked()) {
      if (this.#layout.isTrashed(entry.sessionId) || this.#layout.isArchived(entry.sessionId)) {
        continue;
      }
      if (!await this.#isRemoteCreated(entry.sessionId)) continue;
      const record = await this.#disk.read(entry.sessionId);
      if (!record) continue;
      const summary = this.#toSummary(record, entry.projectId, true);
      if (
        search &&
        !summary.title.toLowerCase().includes(search) &&
        !summary.preview.toLowerCase().includes(search)
      ) {
        continue;
      }
      summaries.push(summary);
    }
    summaries.sort((left, right) =>
      right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
    );
    return summaries;
  }

  async #markedSummary(
    projectId: string,
    sessionId: string,
    marked: boolean,
  ): Promise<SessionSummary> {
    const record = await this.#disk.read(sessionId);
    if (record) return this.#toSummary(record, projectId, marked);
    return {
      id: sessionId,
      title: "New session",
      preview: "",
      createdAt: 0,
      updatedAt: 0,
      state: "idle",
      pending: false,
      projectId,
      projectName: "",
      marked,
      deletedAt: null,
      purgeAt: null,
    };
  }

  async #resumeAfterSeq(sessionId: string): Promise<number> {
    const events = await this.#store.eventsSince(sessionId, 0);
    let seq = 0;
    for (const item of events) {
      if (item.event.type === "session.rewound") {
        seq = item.seq;
        continue;
      }
      if (item.event.type !== "turn.status") continue;
      const status = item.event.status;
      if (status === "completed" || status === "interrupted" || status === "failed") {
        seq = item.seq;
      }
    }
    return seq;
  }

  async #writeMissingMeta(
    projectId: string,
    sessionId: string,
    record: { title: string; createdAt: number },
  ): Promise<void> {
    if (await this.#store.readMeta(sessionId)) return;
    await this.#store.writeMeta({
      id: sessionId,
      projectId,
      grokSessionId: sessionId,
      permissionMode: "ask",
      title: record.title,
      createdAt: record.createdAt,
      clientMessageIds: {},
      clientMessagePayloads: {},
    });
  }

  async #isRemoteCreated(sessionId: string): Promise<boolean> {
    return (await this.#store.readMeta(sessionId))?.createdByRemote === true;
  }

  async #assertCanManage(projectId: string, sessionId: string): Promise<void> {
    if (sessionId.startsWith(PENDING_SESSION_PREFIX)) {
      throw new Error("This session has not been saved and cannot be organized.");
    }
    if (this.#isRunning(sessionId)) {
      throw new Error("A task is still running in this session, so it cannot be organized right now.");
    }
    const project = await this.#projects.resolve(projectId);
    const record = await this.#disk.read(sessionId);
    if (!record) {
      throw new Error("This session could not be found.");
    }
    await assertCwdBelongs(record.cwd, project.path);
  }

  async #permanentlyDelete(sessionId: string): Promise<void> {
    await this.#deliveryStore?.deleteSession(sessionId);
    await this.#disk.delete(sessionId);
    await this.#store.delete(sessionId);
    await this.#attachmentIndex?.remove(sessionId);
  }

  #toSummary(
    record: {
      id: string;
      title: string;
      preview: string;
      createdAt: number;
      updatedAt: number;
      cwd: string;
    },
    projectId: string,
    marked: boolean,
  ): SessionSummary {
    return {
      id: record.id,
      title: record.title,
      preview: record.preview,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      state: this.#isRunning(record.id) ? "active" : "idle",
      pending: false,
      projectId,
      projectName: path.basename(record.cwd),
      marked,
      deletedAt: null,
      purgeAt: null,
    };
  }

  #mutateMany(
    projectId: string,
    sessionIds: string[],
    change: SessionChangeEvent["change"],
    operation: (resolvedProjectId: string, sessionId: string) => Promise<void>,
  ): Promise<SessionMutationResult> {
    return this.#serializeMutation(async () => {
      await this.#projects.resolve(projectId);
      const result: SessionMutationResult = { succeeded: [], failed: [] };
      for (const sessionId of [...new Set(sessionIds)]) {
        try {
          await operation(projectId, sessionId);
          result.succeeded.push(sessionId);
        } catch (error) {
          result.failed.push({
            sessionId,
            message: error instanceof Error ? error.message : "The operation failed.",
          });
        }
      }
      if (result.succeeded.length > 0) {
        this.#emit({ projectId, sessionIds: result.succeeded, change });
      }
      return result;
    });
  }

  #serializeMutation<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.#mutationQueue.then(operation, operation);
    this.#mutationQueue = result.then(() => {}, () => {});
    return result;
  }

  #emit(event: SessionChangeEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // A notification failure on one browser connection must not interrupt an already completed organization operation.
      }
    }
  }
}

function pendingSummary(meta: {
  id: string;
  title: string;
  createdAt: number;
  projectId: string;
}, projectName: string): SessionSummary {
  return {
    id: meta.id,
    title: meta.title,
    preview: "",
    createdAt: meta.createdAt,
    updatedAt: meta.createdAt,
    state: "idle",
    pending: true,
    projectId: meta.projectId,
    projectName,
    marked: false,
    deletedAt: null,
    purgeAt: null,
  };
}

function decodeCursor(cursor: string | null): number {
  if (!cursor) return 0;
  const value = Number(cursor);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

async function assertCwdBelongs(sessionCwd: string, projectPath: string): Promise<void> {
  let realSession: string;
  try {
    realSession = await realpath(sessionCwd);
  } catch {
    throw new Error("The session working directory is invalid.");
  }
  if (realSession !== projectPath) {
    throw new Error("The session does not belong to the current project.");
  }
}
