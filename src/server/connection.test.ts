import assert from "node:assert/strict";
import test from "node:test";

import { CommandRunner } from "../commands/runner.ts";
import { GrokSessionDisk } from "../sessions/disk.ts";
import { RemoteSessionStore } from "../sessions/store.ts";
import type { BrowserTurnEvent } from "../turns/runtime.ts";
import type { SessionChangeEvent } from "../sessions/service.ts";
import {
  BrowserConnection,
  type BrowserConnectionServices,
  type BrowserSocket,
  type TurnApi,
} from "./connection.ts";
import { PresenceTracker } from "./presence.ts";
import { ProjectTaskLocks } from "./project-locks.ts";

class FakeSocket implements BrowserSocket {
  readonly messages: unknown[] = [];
  send(data: string): void {
    this.messages.push(JSON.parse(data));
  }
  close(): void {}
}

test("accepts a message and returns accepted without waiting for Grok", async () => {
  const turns = fakeTurns();
  const services = makeServices(turns);
  const socket = new FakeSocket();
  const connection = new BrowserConnection("conn-1", socket, services);

  await connection.whenIdle();

  connection.receiveText(JSON.stringify({
    type: "session.start",
    requestId: "s",
    projectId: "projects/demo",
  }));
  await connection.whenIdle();

  connection.receiveText(JSON.stringify({
    type: "message.send",
    requestId: "m",
    text: "hello",
    clientMessageId: "c1",
  }));
  await connection.whenIdle();

  const response = socket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { requestId?: string }).requestId === "m"
  ) as { ok: boolean; data: { accepted: boolean; turnId: string } };
  assert.equal(response.ok, true);
  assert.equal(response.data.accepted, true);
  assert.equal(typeof response.data.turnId, "string");
  await connection.disconnect();
  services.presence.dispose();
});

test("creates upload tickets from the authenticated open session binding", async () => {
  const services = makeServices(fakeTurns());
  let received: unknown;
  services.uploads = {
    async createTicket(input) {
      received = input;
      return {
        ticket: "one-time-ticket",
        expiresAtMs: 10,
        attachment: { ...input },
      };
    },
  };
  const socket = new FakeSocket();
  const connection = new BrowserConnection("conn-1", socket, services);
  connection.receiveText(JSON.stringify({
    type: "session.start",
    requestId: "s",
    projectId: "projects/demo",
  }));
  connection.receiveText(JSON.stringify({
    type: "attachment.ticket.create",
    requestId: "ticket",
    originalName: "../screen.png",
    declaredMime: "image/png",
    expectedSize: 123,
  }));
  await connection.whenIdle();

  assert.deepEqual(received, {
    caller: "grok",
    projectId: "projects/demo",
    sessionId: "pending-1",
    originalName: "../screen.png",
    declaredMime: "image/png",
    expectedSize: 123,
  });
  const response = socket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { requestId?: string }).requestId === "ticket"
  ) as { ok: boolean; data: { ticket: string } };
  assert.equal(response.ok, true);
  assert.equal(response.data.ticket, "one-time-ticket");
  await connection.disconnect();
  services.presence.dispose();
});

test("rejects legacy auth frames after cookie-authenticated upgrade", async () => {
  const services = makeServices(fakeTurns());
  const socket = new FakeSocket();
  const connection = new BrowserConnection("conn-1", socket, services);
  connection.receiveText(JSON.stringify({ type: "auth", requestId: "p", token: "secret" }));
  await connection.whenIdle();
  const message = socket.messages[0] as { error?: { code: string } };
  assert.equal(message.error?.code, "unknown_message_type");
  await connection.disconnect();
  services.presence.dispose();
});

test("archives an open session and notifies every connected device", async () => {
  const turns = fakeTurns();
  const listeners: Array<(event: SessionChangeEvent) => void> = [];
  const services = makeServices(turns);
  services.sessions = {
    ...services.sessions,
    async archive(_projectId, sessionIds) {
      const event = { projectId: "projects/demo", sessionIds, change: "archive" as const };
      for (const listener of listeners) listener(event);
      return { succeeded: sessionIds, failed: [] };
    },
    onChange(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  const firstSocket = new FakeSocket();
  const secondSocket = new FakeSocket();
  const first = new BrowserConnection("first", firstSocket, services);
  const second = new BrowserConnection("second", secondSocket, services);

  first.receiveText(JSON.stringify({
    type: "session.start",
    requestId: "s1",
    projectId: "projects/demo",
  }));
  await first.whenIdle();
  await second.whenIdle();

  first.receiveText(JSON.stringify({
    type: "sessions.mutate",
    requestId: "m1",
    projectId: "projects/demo",
    sessionIds: ["pending-1"],
    action: "archive",
  }));
  await first.whenIdle();
  await second.whenIdle();

  const firstEvent = firstSocket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { type?: string }).type === "event" &&
    (item as { event?: { type?: string } }).event?.type === "session.changed"
  ) as { event: { change: string; sessionIds: string[] } };
  const secondEvent = secondSocket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { type?: string }).type === "event" &&
    (item as { event?: { type?: string } }).event?.type === "session.changed"
  ) as { event: { change: string; sessionIds: string[] } };
  assert.equal(firstEvent.event.change, "archive");
  assert.deepEqual(firstEvent.event.sessionIds, ["pending-1"]);
  assert.equal(secondEvent.event.change, "archive");

  first.receiveText(JSON.stringify({
    type: "message.send",
    requestId: "after-archive",
    text: "不应发送",
    clientMessageId: "c-after",
  }));
  await first.whenIdle();
  const response = firstSocket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { requestId?: string }).requestId === "after-archive"
  ) as { ok: boolean };
  assert.equal(response.ok, false);

  await first.disconnect();
  await second.disconnect();
  services.presence.dispose();
});

test("renames a session without requiring the current session binding", async () => {
  let ensured: { projectId: string; sessionId: string } | null = null;
  let renamed: { sessionId: string; title: string } | null = null;
  const turns = fakeTurns();
  turns.renameSession = async (sessionId, title) => {
    renamed = { sessionId, title };
    return { sessionId, title };
  };
  const services = makeServices(turns);
  services.sessions.ensureMeta = async (projectId, sessionId) => {
    ensured = { projectId, sessionId };
  };
  const socket = new FakeSocket();
  const connection = new BrowserConnection("conn-1", socket, services);

  connection.receiveText(JSON.stringify({
    type: "session.rename",
    requestId: "rename-1",
    projectId: "projects/demo",
    sessionId: "session-keep",
    title: "  新名字  ",
  }));
  await connection.whenIdle();

  assert.deepEqual(ensured, { projectId: "projects/demo", sessionId: "session-keep" });
  assert.deepEqual(renamed, { sessionId: "session-keep", title: "新名字" });
  const response = socket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { requestId?: string }).requestId === "rename-1"
  ) as { ok: boolean; data: { sessionId: string; title: string } };
  assert.equal(response.ok, true);
  assert.deepEqual(response.data, { sessionId: "session-keep", title: "新名字" });
  await connection.disconnect();
  services.presence.dispose();
});

test("does not rename when session meta cannot be created", async () => {
  let renamed = false;
  const turns = fakeTurns();
  turns.renameSession = async (sessionId, title) => {
    renamed = true;
    return { sessionId, title };
  };
  const services = makeServices(turns);
  services.sessions.ensureMeta = async () => {
    throw new Error("This session could not be found.");
  };
  const socket = new FakeSocket();
  const connection = new BrowserConnection("conn-1", socket, services);

  connection.receiveText(JSON.stringify({
    type: "session.rename",
    requestId: "rename-2",
    projectId: "projects/demo",
    sessionId: "missing",
    title: "新名字",
  }));
  await connection.whenIdle();

  assert.equal(renamed, false);
  const response = socket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { requestId?: string }).requestId === "rename-2"
  ) as { ok: boolean; error?: { message: string } };
  assert.equal(response.ok, false);
  assert.deepEqual(response.error?.message, { key: "backend.sessionMissing" });
  await connection.disconnect();
  services.presence.dispose();
});

test("releases the project lock after a synchronous session command", async () => {
  const services = makeServices(fakeTurns());
  const socket = new FakeSocket();
  const connection = new BrowserConnection("conn-1", socket, services);

  connection.receiveText(JSON.stringify({
    type: "session.start",
    requestId: "s",
    projectId: "projects/demo",
  }));
  connection.receiveText(JSON.stringify({
    type: "command.run",
    requestId: "c",
    command: "context",
    option: null,
    argument: null,
  }));
  await connection.whenIdle();

  const response = socket.messages.find((item) =>
    typeof item === "object" && item !== null &&
    (item as { requestId?: string }).requestId === "c"
  ) as { ok: boolean };
  assert.equal(response.ok, true);
  assert.equal(services.locks.acquire("projects/demo", "conn-2", "other"), true);
  services.locks.release("projects/demo", "conn-2");
  await connection.disconnect();
  services.presence.dispose();
});

test("stop acknowledgements, failed commands and disconnects do not unlock a running project", async (context) => {
  const turns = fakeTurns();
  const services = makeServices(turns);
  const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
  const pages = sockets.map((socket, index) => new BrowserConnection(`page-${index}`, socket, services));
  const [b, a, reconnectedB] = pages as [BrowserConnection, BrowserConnection, BrowserConnection];
  context.after(async () => {
    await Promise.all(pages.map((page) => page.disconnect()));
    services.locks.dispose();
    services.presence.dispose();
  });
  let nextRequest = 0;
  async function request(page: BrowserConnection, payload: Record<string, unknown>) {
    const requestId = `request-${++nextRequest}`;
    page.receiveText(JSON.stringify({ requestId, ...payload }));
    await page.whenIdle();
    return sockets[pages.indexOf(page)]!.messages.find((message) =>
      (message as { requestId?: string }).requestId === requestId
    ) as { ok: boolean; error?: { code: string } };
  }
  for (const [page, sessionId] of [[b, "b"], [a, "a"]] as const) {
    await request(page, { type: "session.resume", projectId: "projects/demo", sessionId });
  }
  assert.equal((await request(b, { type: "message.send", text: "hello", clientMessageId: "b1" })).ok, true);
  assert.equal((await request(b, { type: "task.stop" })).ok, true);
  const tryA = () => request(a, { type: "message.send", text: "hello", clientMessageId: "a1" });
  assert.equal((await tryA()).error?.code, "project_busy");
  services.commands.run = async () => { throw new Error("The current session is running a task. Try again shortly."); };
  assert.equal((await request(b, { type: "command.run", command: "context" })).ok, false);
  assert.equal((await tryA()).error?.code, "project_busy");
  const sendMessage = turns.sendMessage;
  turns.sendMessage = async () => { throw new Error("message failed"); };
  assert.equal((await request(b, { type: "message.send", text: "again", clientMessageId: "b2" })).ok, false);
  turns.sendMessage = sendMessage;
  assert.equal((await tryA()).error?.code, "project_busy");
  await b.disconnect();
  assert.equal((await tryA()).error?.code, "project_busy");
  await request(reconnectedB, { type: "session.resume", projectId: "projects/demo", sessionId: "b" });
  assert.equal((await request(reconnectedB, { type: "task.stop" })).ok, true);
  turns.emit({ type: "turn.status", sessionId: "b", turnId: "old", status: "completed" });
  assert.equal((await tryA()).error?.code, "project_busy");
  await reconnectedB.disconnect();
  turns.emit({ type: "turn.status", sessionId: "b", turnId: "turn-1", status: "interrupted" });
  assert.equal((await tryA()).ok, true);
});

test("disconnect during acceptance preserves the reservation and permits control after reconnect", async (context) => {
  const turns = fakeTurns();
  const services = makeServices(turns);
  const socket = new FakeSocket();
  const original = new BrowserConnection("original", new FakeSocket(), services);
  const reconnected = new BrowserConnection("reconnected", socket, services);
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const sendMessage = turns.sendMessage;
  turns.sendMessage = async (input) => {
    entered.resolve();
    await proceed.promise;
    return sendMessage(input);
  };
  context.after(async () => {
    proceed.resolve();
    await original.whenIdle();
    await original.disconnect();
    await reconnected.disconnect();
    services.locks.dispose();
    services.presence.dispose();
  });
  original.receiveText(JSON.stringify({ type: "session.resume", requestId: "open", projectId: "projects/demo", sessionId: "b" }));
  original.receiveText(JSON.stringify({ type: "message.send", requestId: "send", text: "hello", clientMessageId: "b1" }));
  await entered.promise;
  await original.disconnect();
  assert.equal(services.locks.acquire("projects/demo", "page-a", "a"), false);
  reconnected.receiveText(JSON.stringify({ type: "session.resume", requestId: "reopen", projectId: "projects/demo", sessionId: "b" }));
  await reconnected.whenIdle();
  proceed.resolve();
  await original.whenIdle();
  assert.equal(services.locks.acquire("projects/demo", "page-a", "a"), false);
  reconnected.receiveText(JSON.stringify({ type: "task.stop", requestId: "stop" }));
  await reconnected.whenIdle();
  assert.equal((socket.messages.at(-1) as { ok: boolean }).ok, true);
  turns.emit({ type: "turn.status", sessionId: "b", turnId: "turn-1", status: "interrupted" });
  assert.equal(services.locks.acquire("projects/demo", "page-a", "a"), true);
});

function fakeTurns(): TurnApi & { emit(event: BrowserTurnEvent): void } {
  const listeners = new Set<(event: BrowserTurnEvent) => void>();
  return {
    emit(event) {
      for (const listener of listeners) listener(event);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async sendMessage(input) {
      for (const listener of listeners) listener({
        type: "turn.accepted", sessionId: input.sessionId, turnId: "turn-1",
      });
      return {
        accepted: true,
        turnId: "turn-1",
        sessionId: input.sessionId,
        clientMessageId: input.clientMessageId,
      };
    },
    async stop() {},
    async toggleAlwaysApprove() {
      return { enabled: true };
    },
    async answerApproval() {
      return true;
    },
    async eventsSince() {
      return [];
    },
    pendingApprovals() {
      return [];
    },
    activeTurnId() {
      return null;
    },
    async renameSession(sessionId, title) {
      return { sessionId, title };
    },
  };
}

function makeServices(turns: TurnApi): BrowserConnectionServices {
  const presence = new PresenceTracker();
  const disk = new GrokSessionDisk("/tmp");
  const store = new RemoteSessionStore("/tmp/grok-remote-conn-test");
  const opened = {
    session: {
      id: "pending-1",
      title: "New session",
      preview: "",
      createdAt: 1,
      updatedAt: 1,
      state: "idle" as const,
      pending: true,
      projectId: "projects/demo",
      projectName: "demo",
      marked: false,
      deletedAt: null,
      purgeAt: null,
    },
    tasks: [],
    older: [],
    activeTurnId: null,
    alwaysApprove: false,
    lastSeq: 0,
    resumeAfterSeq: 0,
  };
  return {
    projects: {
      async list() {
        return [{ id: "projects/demo", name: "demo", rootId: "projects" }];
      },
    },
    sessions: {
      async list() {
        return { sessions: [], marked: [], nextCursor: null };
      },
      async start() {
        return opened;
      },
      async open(_projectId, sessionId) {
        return { ...opened, session: { ...opened.session, id: sessionId, pending: false } };
      },
      async archive(_projectId, sessionIds) {
        return { succeeded: sessionIds, failed: [] };
      },
      async unarchive(_projectId, sessionIds) {
        return { succeeded: sessionIds, failed: [] };
      },
      async moveToTrash(_projectId, sessionIds) {
        return { succeeded: sessionIds, failed: [] };
      },
      async restoreTrash(_projectId, sessionIds) {
        return { succeeded: sessionIds, failed: [] };
      },
      async deleteTrash(_projectId, sessionIds) {
        return { succeeded: sessionIds, failed: [] };
      },
      async setMarked(projectId, sessionId, marked) {
        return { ...opened.session, id: sessionId, projectId, marked, pending: false };
      },
      async ensureMeta() {},
    },
    turns,
    commands: new CommandRunner(
      {
        async toggleAlwaysApprove() {
          return turns.toggleAlwaysApprove("");
        },
        cachedModels() {
          return [];
        },
        async inspectSession() {
          return { sessionId: "pending-1" };
        },
        async setModel(_sessionId, modelId, reasoningEffort) {
          return { sessionId: "pending-1", modelId, reasoningEffort };
        },
        async setEffort(_sessionId, reasoningEffort) {
          return { sessionId: "pending-1", modelId: "grok", reasoningEffort };
        },
        async enterPlan() {
          return { sessionId: "pending-1" };
        },
        async renameSession(_sessionId, title) {
          return { sessionId: "pending-1", title };
        },
        async compact() {
          return { turnId: "turn-cmd" };
        },
        async rewind() {
          return { kind: "rewind" as const, sessionId: "pending-1", promptText: null };
        },
      },
      disk,
      store,
    ),
    locks: new ProjectTaskLocks(turns),
    presence,
  };
}

test("ping and read-only lists bypass a blocked resume while event catch-up stays ordered", async (t) => {
  const turns = fakeTurns();
  const services = makeServices(turns);
  const socket = new FakeSocket();
  const connection = new BrowserConnection("test", socket, services);
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const open = services.sessions.open;
  services.sessions.open = async (...args) => { started(); await gate; return open(...args); };
  t.after(async () => { await connection.disconnect(); services.presence.dispose(); });
  connection.receiveText(JSON.stringify({ type: "session.resume", requestId: "slow", projectId: "projects/demo", sessionId: "session-1" }));
  await entered;
  try {
    assert.equal(connection.receiveText("not json"), false);
    assert.equal(connection.receiveText('{"type":"connection.ping","requestId":"ping"}'), true);
    for (const type of ["projects.list", "commands.list", "sessions.list"]) {
      connection.receiveText(JSON.stringify({ type, requestId: type, projectId: "projects/demo" }));
    }
    connection.receiveText('{"type":"events.resume","requestId":"events","afterSeq":0}');
    await new Promise((resolve) => setImmediate(resolve));
    const ids = socket.messages.map((message) => (message as { requestId: string }).requestId);
    for (const id of ["ping", "projects.list", "commands.list", "sessions.list"]) assert.ok(ids.includes(id));
    assert.equal(ids.includes("events"), false);
  } finally { release(); await connection.whenIdle(); }
  const ids = socket.messages.map((message) => (message as { requestId: string }).requestId);
  assert.ok(ids.indexOf("slow") < ids.indexOf("events"));
});
