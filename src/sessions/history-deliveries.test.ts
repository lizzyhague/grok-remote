import assert from "node:assert/strict";
import test from "node:test";
import { formatDeliveryResultsBlock } from "../deliveries/message.ts";
import type { DeliveryResult } from "../deliveries/prepare.ts";
import type { TurnDeliveries } from "../deliveries/store.ts";
import { parseUpdatesJsonl, sliceTurnPage } from "./history.ts";

const result: Extract<DeliveryResult, { status: "available" }> = { status: "available", path: "/example/report.pdf", name: "report.pdf",
  attachmentId: "12345678-1234-1234-1234-123456789abc", size: 8, expiresAtMs: 1234567890000,
  binding: { caller: "grok", projectId: "projects/demo", sessionId: "session" } };
const link = "[report](/deliver?path=%2Fexample%2Freport.pdf)";
function line(kind: string, text: string, meta: Record<string, unknown> = {}, extra = {}) {
  return JSON.stringify({ method: "session/update", params: { _meta: meta,
    update: { sessionUpdate: kind, content: { type: "text", text }, ...extra } } });
}
function record(turnId: string, extra: Partial<TurnDeliveries> = {}): TurnDeliveries {
  return { turnId, deliveries: [result], createdAtMs: 1, ...extra };
}

test("history attaches public results by prompt ID before prompt index and per-segment paths", () => {
  const source = [line("user_message_chunk", "user", { promptIndex: 3 }),
    line("agent_message_chunk", link, { promptId: "native" }),
    line("agent_thought_chunk", "hidden", { promptId: "native" }),
    line("agent_message_chunk", "[other](/deliver?path=%2Fexample%2Fother.zip)", { promptId: "native" }),
  ].join("\n");
  const turns = parseUpdatesJsonl(source, { deliveryRecords: [
    record("wrong-index", { promptIndex: 3, deliveries: [{ ...result, name: "wrong" }] }),
    record("correct", { promptId: "native", deliveries: [result,
      { status: "failed", reason: "unavailable", path: "/example/other.zip", name: "other.zip" }] }),
  ] });
  const assistants = turns[0]!.items.filter((item) => item.type === "message" && item.role === "assistant");
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0]?.type === "message" && assistants[0].deliveries?.[0]?.name, "report.pdf");
  assert.equal(assistants[1]?.type === "message" && assistants[1].deliveries?.[0]?.name, "other.zip");
  assert.equal(JSON.stringify(turns).includes('"binding"'), false);
});

test("history falls back to prompt index and sequence/path sets for unindexed interrupted records", () => {
  const indexed = [line("user_message_chunk", "user", { promptIndex: 0 }), line("agent_message_chunk", link)].join("\n");
  const indexedTurns = parseUpdatesJsonl(indexed, { deliveryRecords: [record("remote", { promptIndex: 0 })] });
  assert.equal(indexedTurns[0]!.items.some((item) => item.type === "message" && item.deliveries?.length === 1), true);
  const unindexed = [line("user_message_chunk", "one", { promptId: "one" }), line("agent_message_chunk", link, { promptId: "one" }),
    line("user_message_chunk", "two", { promptId: "two" }), line("agent_message_chunk", link, { promptId: "two" })].join("\n");
  const turns = parseUpdatesJsonl(unindexed, { deliveryRecords: [record("a", { deliveries: [{ ...result, name: "first" }] }),
    record("b", { deliveries: [{ ...result, name: "second" }] })] });
  assert.deepEqual(turns.flatMap((turn) => turn.items.flatMap((item) => item.type === "message" ? item.deliveries?.map((d) => d.name) ?? [] : [])), ["first", "second"]);
});

test("history falls back by matching paths when the native metadata is unavailable in the log", () => {
  const source = line("user_message_chunk", "hello") + "\n" + line("agent_message_chunk", link);
  const turns = parseUpdatesJsonl(source, { deliveryRecords: [record("remote", { promptId: "native-only-live" })] });
  assert.equal(turns.some((turn) => turn.items.some((item) => item.type === "message" && item.deliveries?.[0]?.name === "report.pdf")), true);
});

test("history strips complete delivery feedback while preserving ordinary user marker mentions", () => {
  const text = `hello\n\n${formatDeliveryResultsBlock([result])}`;
  const source = line("user_message_chunk", text, { promptId: "one" }) + "\n" +
    line("user_message_chunk", "mention [AI_REMOTE_DELIVERY_RESULTS_V1] in prose", { promptId: "two" });
  const turns = parseUpdatesJsonl(source);
  assert.equal(turns[0]?.items[0]?.type === "message" && turns[0].items[0].text, "hello");
  assert.equal(turns[1]?.items[0]?.type === "message" && turns[1].items[0].text, "mention [AI_REMOTE_DELIVERY_RESULTS_V1] in prose");
});

test("delivery metadata counts toward page byte budgets and inactive native branches remain hidden", () => {
  const source = [line("user_message_chunk", "one", { promptIndex: 0 }), line("agent_message_chunk", link, { promptId: "one" }),
    line("user_message_chunk", "two", { promptIndex: 1 }), line("agent_message_chunk", link, { promptId: "two" })].join("\n");
  const records = [record("one", { promptId: "one" }), record("two", { promptId: "two", deliveries: [{ ...result, name: "large".repeat(100) }] })];
  const turns = parseUpdatesJsonl(source, { deliveryRecords: records });
  const without = parseUpdatesJsonl(source);
  const budget = Buffer.byteLength(JSON.stringify(without)) + 20;
  assert.equal(sliceTurnPage(without, 20, budget).tasks.length, 2);
  const page = sliceTurnPage(turns, 20, budget);
  assert.deepEqual(page.tasks.map((turn) => turn.id), ["two"]);
  assert.deepEqual(page.older.map((turn) => turn.id), ["one"]);
  assert.deepEqual(parseUpdatesJsonl(source, { activePromptIndex: 0, deliveryRecords: records }).map((turn) => turn.id), ["one"]);
});
