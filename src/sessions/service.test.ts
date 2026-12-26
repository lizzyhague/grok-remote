import { DeliveryStore } from "../deliveries/store.ts";
import type { DeliveryResult } from "../deliveries/prepare.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { formatPrivateAttachmentPathsBlock } from "../attachments/private-paths.ts";
import { ProjectCatalog } from "../projects/catalog.ts";
import { AttachmentDisplayIndex } from "./attachment-index.ts";
import { GrokSessionDisk } from "./disk.ts";
import { SessionLayoutStore } from "./layout-store.ts";
import { SessionService, TRASH_RETENTION_SECONDS } from "./service.ts";
import { RemoteSessionStore } from "./store.ts";

async function createFixture(context: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "grok-remote-service-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "projects", "alpha");
  await mkdir(projectPath, { recursive: true });
  const catalog = await ProjectCatalog.fromRoots([{
    id: "workspace",
    path: path.join(root, "projects"),
  }]);
  const grokHome = path.join(root, "grok-home");
  const group = path.join(grokHome, "sessions", encodeURIComponent(projectPath));
  await mkdir(path.join(group, "session-keep"), { recursive: true });
  await writeSummary(path.join(group, "session-keep"), "session-keep", projectPath, "Keep me");
  const layout = await SessionLayoutStore.open(path.join(root, "layout.json"));
  const store = new RemoteSessionStore(path.join(root, "state"));
  await markRemoteCreated(store, "session-keep", "workspace/alpha", "Keep me");
  return {
    catalog,
    disk: new GrokSessionDisk(grokHome),
    store,
    layout,
    projectId: "workspace/alpha",
    projectPath,
    grokHome,
    group,
    root,
  };
}

async function writeSummary(
  directory: string,
  id: string,
  cwd: string,
  title: string,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "summary.json"), JSON.stringify({
    info: { id, cwd },
    generated_title: title,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    last_active_at: "2026-01-02T00:00:00.000Z",
  }));
}

async function markRemoteCreated(
  store: RemoteSessionStore,
  id: string,
  projectId: string,
  title: string,
): Promise<void> {
  await store.writeMeta({
    id,
    projectId,
    grokSessionId: id,
    createdByRemote: true,
    permissionMode: "ask",
    title,
    createdAt: 1,
    clientMessageIds: {},
    clientMessagePayloads: {},
  });
}

test("lists disk sessions and keeps pending sessions off the list", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  await service.start(projectId);
  const page = await service.list(projectId);
  assert.deepEqual(page.sessions.map((session) => session.id), ["session-keep"]);
  assert.equal(page.sessions[0]?.pending, false);
  assert.equal(page.sessions[0]?.projectName, "alpha");
});

test("lists only sessions created by Grok Remote in every view", async (context) => {
  const { catalog, disk, store, layout, projectId, projectPath, group } =
    await createFixture(context);
  for (const id of ["external-active", "external-archived", "external-trash", "external-marked"]) {
    await writeSummary(path.join(group, id), id, projectPath, id);
  }
  const service = new SessionService(catalog, disk, store, layout);
  await service.ensureMeta(projectId, "external-active");
  assert.equal((await store.readMeta("external-active"))?.createdByRemote, undefined);
  await layout.archive("external-archived", projectId);
  await layout.moveToTrash({
    sessionId: "external-trash",
    projectId,
    deletedAt: 100,
    origin: "active",
  });
  await layout.mark("external-marked", projectId);

  const active = await service.list(projectId);
  assert.deepEqual(active.sessions.map((session) => session.id), ["session-keep"]);
  assert.deepEqual(active.marked, []);
  assert.deepEqual((await service.list(projectId, { view: "archived" })).sessions, []);
  assert.deepEqual((await service.list(projectId, { view: "trash" })).sessions, []);
});

test("archives a session, hides it from active, and restores it", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);

  assert.deepEqual(await service.archive(projectId, ["session-keep"]), {
    succeeded: ["session-keep"],
    failed: [],
  });
  assert.deepEqual((await service.list(projectId)).sessions, []);
  assert.equal((await service.list(projectId, { view: "archived" })).sessions[0]?.id, "session-keep");

  assert.deepEqual(await service.unarchive(projectId, ["session-keep"]), {
    succeeded: ["session-keep"],
    failed: [],
  });
  assert.equal((await service.list(projectId)).sessions[0]?.id, "session-keep");
  assert.deepEqual((await service.list(projectId, { view: "archived" })).sessions, []);
});

test("moves an active session to trash and restores it to the active list", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const now = 1_000;
  const service = new SessionService(catalog, disk, store, layout, { now: () => now });

  const removed = await service.moveToTrash(projectId, ["session-keep"], "active");
  assert.deepEqual(removed, { succeeded: ["session-keep"], failed: [] });
  assert.deepEqual((await service.list(projectId)).sessions, []);
  const trash = await service.list(projectId, { view: "trash" });
  assert.equal(trash.sessions[0]?.id, "session-keep");
  assert.equal(trash.sessions[0]?.deletedAt, now);
  assert.equal(trash.sessions[0]?.purgeAt, now + TRASH_RETENTION_SECONDS);

  await assert.rejects(
    () => service.open(projectId, "session-keep"),
    /trash/u,
  );

  assert.deepEqual(await service.restoreTrash(projectId, ["session-keep"]), {
    succeeded: ["session-keep"],
    failed: [],
  });
  assert.equal((await service.list(projectId)).sessions[0]?.id, "session-keep");
  assert.deepEqual((await service.list(projectId, { view: "trash" })).sessions, []);
});

test("restores a trashed archived session back to archived", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  await service.archive(projectId, ["session-keep"]);
  await service.moveToTrash(projectId, ["session-keep"], "archived");
  assert.deepEqual((await service.list(projectId, { view: "archived" })).sessions, []);
  await service.restoreTrash(projectId, ["session-keep"]);
  assert.equal((await service.list(projectId, { view: "archived" })).sessions[0]?.id, "session-keep");
});

test("permanently deletes selected trash sessions immediately", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  await service.moveToTrash(projectId, ["session-keep"], "active");

  assert.deepEqual(await service.deleteTrash(projectId, ["session-keep"]), {
    succeeded: ["session-keep"],
    failed: [],
  });
  assert.equal(layout.isTrashed("session-keep"), false);
  assert.equal(await disk.read("session-keep"), null);
  assert.deepEqual((await service.list(projectId)).sessions, []);
  assert.deepEqual((await service.list(projectId, { view: "trash" })).sessions, []);
});

test("refuses to permanently delete a session that is not in trash", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  const result = await service.deleteTrash(projectId, ["session-keep"]);
  assert.equal(result.succeeded.length, 0);
  assert.match(result.failed[0]?.message ?? "", /Only sessions in trash/u);
  assert.equal((await service.list(projectId)).sessions[0]?.id, "session-keep");
});

test("permanently deletes trash entries after thirty days", async (context) => {
  const { catalog, disk, store, layout, projectId, group, projectPath } = await createFixture(context);
  await writeSummary(path.join(group, "session-old"), "session-old", projectPath, "Old");
  await layout.moveToTrash({
    sessionId: "session-old",
    projectId,
    deletedAt: 100,
    origin: "active",
  });
  const service = new SessionService(catalog, disk, store, layout, {
    now: () => 100 + TRASH_RETENTION_SECONDS,
  });
  assert.deepEqual(await service.purgeExpired(), { deleted: 1, failed: [] });
  assert.equal(layout.isTrashed("session-old"), false);
  assert.equal(await disk.read("session-old"), null);
});

test("rechecks retention after an expired session is restored and trashed again", async (context) => {
  const { catalog, disk, store, layout, projectId, group, projectPath, root } =
    await createFixture(context);
  await writeSummary(path.join(group, "session-blocking"), "session-blocking", projectPath, "Block");
  for (const sessionId of ["session-blocking", "session-keep"]) {
    await layout.moveToTrash({
      sessionId,
      projectId,
      deletedAt: 100,
      origin: "active",
    });
  }
  const firstDeleteStarted = Promise.withResolvers<void>();
  const releaseFirstDelete = Promise.withResolvers<void>();
  const attachmentIndex = await AttachmentDisplayIndex.open(path.join(root, "attachments"));
  const removeAttachmentIndex = attachmentIndex.remove.bind(attachmentIndex);
  attachmentIndex.remove = async (sessionId) => {
    if (sessionId === "session-blocking") {
      firstDeleteStarted.resolve();
      await releaseFirstDelete.promise;
    }
    await removeAttachmentIndex(sessionId);
  };
  let now = 100 + TRASH_RETENTION_SECONDS;
  const service = new SessionService(catalog, disk, store, layout, {
    now: () => now,
    attachmentIndex,
  });

  const cleanup = service.purgeExpired();
  await firstDeleteStarted.promise;
  const restore = service.restoreTrash(projectId, ["session-keep"]);
  now += 1;
  const retrash = service.moveToTrash(projectId, ["session-keep"], "active");
  releaseFirstDelete.resolve();
  assert.deepEqual(await restore, { succeeded: ["session-keep"], failed: [] });
  assert.deepEqual(await retrash, {
    succeeded: ["session-keep"],
    failed: [],
  });

  assert.deepEqual(await cleanup, { deleted: 1, failed: [] });
  assert.equal(layout.isTrashed("session-blocking"), false);
  assert.deepEqual(layout.trashEntry("session-keep"), {
    sessionId: "session-keep",
    projectId,
    deletedAt: now,
    origin: "active",
  });
  assert.notEqual(await disk.read("session-keep"), null);
});

test("does not archive a session while its task is active", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout, {
    isRunning: (sessionId) => sessionId === "session-keep",
  });
  const result = await service.archive(projectId, ["session-keep"]);
  assert.equal(result.succeeded.length, 0);
  assert.match(result.failed[0]?.message ?? "", /task is still running/u);
});

test("refuses to mutate a pending session", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  const opened = await service.start(projectId);
  const result = await service.moveToTrash(projectId, [opened.session.id], "active");
  assert.equal(result.succeeded.length, 0);
  assert.match(result.failed[0]?.message ?? "", /has not been saved/u);
});

test("pins marked sessions across projects and omits them from the directory page", async (context) => {
  const { catalog, disk, store, layout, projectId, grokHome, projectPath } = await createFixture(context);
  const betaPath = path.join(path.dirname(projectPath), "beta");
  await mkdir(betaPath, { recursive: true });
  const betaGroup = path.join(grokHome, "sessions", encodeURIComponent(betaPath));
  await writeSummary(path.join(betaGroup, "session-beta"), "session-beta", betaPath, "Other project");
  await markRemoteCreated(store, "session-beta", "workspace/beta", "Other project");
  const service = new SessionService(catalog, disk, store, layout);

  const pinned = await service.setMarked("workspace/beta", "session-beta", true);
  assert.equal(pinned.marked, true);
  assert.equal(pinned.projectId, "workspace/beta");
  assert.equal(layout.isMarked("session-beta"), true);

  const page = await service.list(projectId);
  assert.deepEqual(page.sessions.map((session) => session.id), ["session-keep"]);
  assert.deepEqual(page.marked.map((session) => session.id), ["session-beta"]);
  assert.equal(page.marked[0]?.projectId, "workspace/beta");

  const unmarked = await service.setMarked("workspace/beta", "session-beta", false);
  assert.equal(unmarked.marked, false);
  assert.equal(layout.isMarked("session-beta"), false);
});

test("keeps archived marked sessions out of the recent-session pin group", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  await service.setMarked(projectId, "session-keep", true);
  await service.archive(projectId, ["session-keep"]);
  const page = await service.list(projectId);
  assert.deepEqual(page.sessions, []);
  assert.deepEqual(page.marked, []);
});

test("creates session meta for a disk session that was never opened", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  await store.delete("session-keep");
  assert.equal(await store.readMeta("session-keep"), null);

  await service.ensureMeta(projectId, "session-keep");
  const meta = await store.readMeta("session-keep");
  assert.equal(meta?.id, "session-keep");
  assert.equal(meta?.projectId, projectId);
  assert.equal(meta?.grokSessionId, "session-keep");
  assert.equal(meta?.title, "Keep me");
  assert.equal(meta?.permissionMode, "ask");
  assert.equal(meta?.createdByRemote, undefined);

  await store.writeMeta({ ...meta!, title: "cached" });
  await service.ensureMeta(projectId, "session-keep");
  assert.equal((await store.readMeta("session-keep"))?.title, "cached");
});

test("refuses to prepare rename meta for pending or foreign sessions", async (context) => {
  const { catalog, disk, store, layout, projectId, grokHome, projectPath } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  const opened = await service.start(projectId);
  await assert.rejects(
    () => service.ensureMeta(projectId, opened.session.id),
    /has not been saved/u,
  );
  await assert.rejects(
    () => service.ensureMeta(projectId, "missing-session"),
    /could not be found/u,
  );

  const betaPath = path.join(path.dirname(projectPath), "beta");
  await mkdir(betaPath, { recursive: true });
  const betaGroup = path.join(grokHome, "sessions", encodeURIComponent(betaPath));
  await writeSummary(path.join(betaGroup, "session-beta"), "session-beta", betaPath, "Other project");
  await assert.rejects(
    () => service.ensureMeta(projectId, "session-beta"),
    /does not belong to the current project/u,
  );
});

test("refuses to pin a pending session", async (context) => {
  const { catalog, disk, store, layout, projectId } = await createFixture(context);
  const service = new SessionService(catalog, disk, store, layout);
  const opened = await service.start(projectId);
  await assert.rejects(
    () => service.setMarked(projectId, opened.session.id, true),
    /has not been saved/u,
  );
});

test("opens only the active Grok history branch after rewind", async (context) => {
  const { catalog, disk, store, layout, projectId, group } = await createFixture(context);
  const sessionDir = path.join(group, "session-keep");
  await writeFile(path.join(sessionDir, "updates.jsonl"), [
    historyUserLine(0, "base"),
    historyAgentLine("base-turn", "base reply"),
    historyCompletedLine("base-turn"),
    historyUserLine(1, "rewound"),
    historyAgentLine("old-turn", "old reply"),
    historyCompletedLine("old-turn", "cancelled"),
  ].join("\n"));
  await writeFile(
    path.join(sessionDir, "rewind_points.jsonl"),
    `${JSON.stringify({ prompt_index: 0 })}\n`,
  );

  const service = new SessionService(catalog, disk, store, layout);
  const opened = await service.open(projectId, "session-keep");
  assert.deepEqual(opened.tasks.map((turn) => turn.id), ["base-turn"]);
  assert.equal(JSON.stringify(opened.tasks).includes("rewound"), false);
});

test("opens history without internal path blocks or stored attachment paths", async (context) => {
  const { catalog, disk, store, layout, projectId, group, root } = await createFixture(context);
  const attachmentPath = "/example/uploads/blobs/ab/id-1.pdf";
  const block = formatPrivateAttachmentPathsBlock([{
    id: "id-1",
    originalName: "报告.pdf",
    path: attachmentPath,
    mimeType: "application/pdf",
    size: 12,
  }]);
  await writeFile(path.join(group, "session-keep", "updates.jsonl"), [
    historyUserLine(0, `请看这个\n\n${block}`),
    historyAgentLine("keep-turn", `打开了 ${attachmentPath}`),
    historyCompletedLine("keep-turn"),
  ].join("\n"));
  const attachmentIndex = await AttachmentDisplayIndex.open(path.join(root, "state"));
  const service = new SessionService(catalog, disk, store, layout, { attachmentIndex });
  const opened = await service.open(projectId, "session-keep");
  const visible = JSON.stringify(opened.tasks);
  assert.equal(visible.includes(attachmentPath), false);
  assert.equal(visible.includes("AI_REMOTE_PRIVATE_ATTACHMENT_PATHS_V1"), false);
  assert.match(visible, /请看这个/u);
  assert.match(visible, /Attachment: 报告\.pdf/u);
  await service.moveToTrash(projectId, ["session-keep"], "active");
  await service.deleteTrash(projectId, ["session-keep"]);
  assert.deepEqual(await attachmentIndex.mappingsFor("session-keep"), []);
});

function historyUserLine(promptIndex: number, text: string): string {
  return JSON.stringify({
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
        _meta: { promptIndex },
      },
    },
  });
}

function historyAgentLine(promptId: string, text: string): string {
  return JSON.stringify({
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
      _meta: { promptId },
    },
  });
}

function historyCompletedLine(promptId: string, stopReason = "end_turn"): string {
  return JSON.stringify({
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "turn_completed",
        prompt_id: promptId,
        stop_reason: stopReason,
      },
    },
  });
}


test("delivery downloads survive trash and restore but are removed with permanently deleted sessions", async (t) => {
  const f = await createFixture(t);
  const deliveryStore = await DeliveryStore.open(path.join(f.root, "state"));
  const delivery: DeliveryResult = { status: "available", path: "/example/report.pdf", name: "report.pdf", size: 8,
    attachmentId: "12345678-1234-1234-1234-123456789abc", expiresAtMs: Date.now() + 60_000,
    binding: { caller: "grok", projectId: f.projectId, sessionId: "session-keep" } };
  await deliveryStore.saveTurnDeliveries("session-keep", { turnId: "turn", deliveries: [delivery], createdAtMs: 1 });
  const service = new SessionService(f.catalog, f.disk, f.store, f.layout, { deliveryStore });
  await service.moveToTrash(f.projectId, ["session-keep"], "active");
  assert.ok(deliveryStore.findAvailable(delivery.attachmentId));
  await service.restoreTrash(f.projectId, ["session-keep"]);
  assert.ok(deliveryStore.findAvailable(delivery.attachmentId));
  await service.moveToTrash(f.projectId, ["session-keep"], "active");
  assert.deepEqual((await service.deleteTrash(f.projectId, ["session-keep"])).succeeded, ["session-keep"]);
  assert.equal(deliveryStore.findAvailable(delivery.attachmentId), null);
  assert.deepEqual(deliveryStore.getPendingFeedback("session-keep"), []);
  assert.equal((await DeliveryStore.open(path.join(f.root, "state"))).findAvailable(delivery.attachmentId), null);
});

test("opening history restores delivery metadata and draft cleanup removes pending delivery files", async (t) => {
  const f = await createFixture(t);
  const deliveryStore = await DeliveryStore.open(path.join(f.root, "state"));
  const result: DeliveryResult = { status: "failed", reason: "interrupted", path: "/example/report.pdf", name: "report.pdf" };
  await deliveryStore.saveTurnDeliveries("session-keep", { turnId: "turn", promptId: "native", deliveries: [result], createdAtMs: 1 });
  await writeFile(path.join(f.group, "session-keep", "updates.jsonl"), [
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[file](/deliver?path=%2Fexample%2Freport.pdf)" } },
  ].map((update) => JSON.stringify({ method: "session/update", params: { _meta: { promptId: "native" }, update } })).join("\n"));
  const service = new SessionService(f.catalog, f.disk, f.store, f.layout, { deliveryStore });
  const opened = await service.open(f.projectId, "session-keep");
  assert.equal(opened.tasks.flatMap((task) => task.items).some((item) => item.type === "message" && item.deliveries?.[0]?.status === "failed"), true);
  const pending = await f.store.createPending(f.projectId);
  await deliveryStore.saveTurnDeliveries(pending.id, { turnId: "draft", deliveries: [result], createdAtMs: 1 });
  assert.equal(await service.discardUnboundPending(), 1);
  assert.deepEqual(deliveryStore.deliveriesForSession(pending.id), []);
});
