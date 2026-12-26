import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { DeliveryResult } from "./prepare.ts";
import { DeliveryStore } from "./store.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "grok-delivery-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: await DeliveryStore.open(root) };
}
function available(sessionId = "session") : Extract<DeliveryResult, { status: "available" }> {
  return { status: "available", path: "/example/report.pdf", name: "报告.pdf", attachmentId: randomUUID(), size: 8,
    expiresAtMs: Date.now() + 60_000, binding: { caller: "grok", projectId: "projects/demo", sessionId } };
}

test("restores private download bindings and pending feedback after restart, returning independent copies", async (t) => {
  const { root, store } = await fixture(t);
  const result = available();
  await store.saveTurnDeliveries("session", { turnId: "turn", promptId: "prompt", promptIndex: 4, deliveries: [result], createdAtMs: 1 });
  assert.equal((await stat(path.join(root, "deliveries"))).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(root, "deliveries/session.json"))).mode & 0o777, 0o600);
  const restarted = await DeliveryStore.open(root);
  assert.deepEqual(restarted.findAvailable(result.attachmentId), result);
  assert.deepEqual(restarted.getPendingFeedback("session"), [result]);
  restarted.getPendingFeedback("session")[0]!.name = "changed";
  restarted.deliveriesForSession("session")[0]!.deliveries.length = 0;
  restarted.findAvailable(result.attachmentId)!.binding.projectId = "changed";
  assert.deepEqual(restarted.findAvailable(result.attachmentId), result);
  await restarted.clearPendingFeedback("session");
  assert.deepEqual((await DeliveryStore.open(root)).getPendingFeedback("session"), []);
  assert.ok(restarted.findAvailable(result.attachmentId));
});

test("serializes concurrent writes, replaces a turn idempotently, and guards feedback consumption", async (t) => {
  const { root, store } = await fixture(t);
  const first = available(), second = available();
  await Promise.all([first, second].map((item, index) => store.saveTurnDeliveries("session", {
    turnId: `turn-${index}`, promptIndex: index, deliveries: [item], createdAtMs: index,
  })));
  await store.clearPendingFeedback("session", [first]);
  assert.deepEqual(store.getPendingFeedback("session"), [second]);
  const replacement = available();
  await store.saveTurnDeliveries("session", { turnId: "turn-1", deliveries: [replacement], createdAtMs: 3 });
  assert.equal(store.deliveriesForSession("session").length, 2);
  assert.equal(store.findAvailable(second.attachmentId), null);
  assert.ok(store.findAvailable(replacement.attachmentId));
  await store.drain();
  assert.equal(JSON.parse(await readFile(path.join(root, "deliveries/session.json"), "utf8")).records.length, 2);
});

test("rewind removes indexed turns from the boundary, the latest unindexed record and pending feedback", async (t) => {
  const { root, store } = await fixture(t);
  const results = [available(), available(), available()];
  for (const [index, result] of results.entries()) await store.saveTurnDeliveries("session", {
    turnId: `turn-${index}`, ...(index < 2 ? { promptIndex: index } : {}), deliveries: [result], createdAtMs: index,
  });
  await store.clearAfterRewind("session", 1);
  assert.deepEqual(store.deliveriesForSession("session").map((record) => record.turnId), ["turn-0"]);
  assert.ok(store.findAvailable(results[0]!.attachmentId));
  assert.equal(store.findAvailable(results[1]!.attachmentId), null);
  assert.equal(store.findAvailable(results[2]!.attachmentId), null);
  assert.deepEqual((await DeliveryStore.open(root)).getPendingFeedback("session"), []);
});

test("permanent deletion removes disk state and rejects late saves without affecting other sessions", async (t) => {
  const { root, store } = await fixture(t);
  const removed = available(), kept = available("other");
  await store.saveTurnDeliveries("session", { turnId: "turn", deliveries: [removed], createdAtMs: 1 });
  await store.saveTurnDeliveries("other", { turnId: "turn", deliveries: [kept], createdAtMs: 1 });
  await Promise.all([
    store.deleteSession("session"),
    store.saveTurnDeliveries("session", { turnId: "late", deliveries: [removed], createdAtMs: 2 }),
  ]);
  assert.equal(store.findAvailable(removed.attachmentId), null);
  assert.ok((await DeliveryStore.open(root)).findAvailable(kept.attachmentId));
  await assert.rejects(readFile(path.join(root, "deliveries/session.json")), { code: "ENOENT" });
  assert.throws(() => store.deleteSession("../escape"), /Invalid delivery session/u);
});

test("disk parsing discards invalid results, wrong callers, cross-session bindings and malformed records", async (t) => {
  const { root } = await fixture(t);
  const good = available();
  const results = [good, { ...good, size: -1 }, { ...good, binding: { ...good.binding, caller: "codex" } },
    { ...good, binding: { ...good.binding, sessionId: "other" } }, { ...good, expiresAtMs: "bad" },
    { ...good, attachmentId: "not-a-uuid" }, { ...good, status: "failed", reason: "unknown" }];
  await writeFile(path.join(root, "deliveries/session.json"), JSON.stringify({ version: 1,
    records: [{ turnId: "ok", deliveries: results, createdAtMs: 1 }, { turnId: 5, createdAtMs: 1 }], pendingFeedback: results }));
  const store = await DeliveryStore.open(root);
  assert.deepEqual(store.getPendingFeedback("session"), [good]);
  assert.deepEqual(store.deliveriesForSession("session")[0]?.deliveries, [good]);
  assert.equal(store.deliveriesForSession("session").length, 1);
});
