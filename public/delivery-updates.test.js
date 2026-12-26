import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { grokRemoteI18n } from "./i18n.test-support.js";
import { findDeliveryLinks, renderMarkdown } from "./markdown.js";
import { relabelDeliveryCards } from "./delivery-card.js";
import { descendants, recordingDocument } from "./delivery-card.test-support.js";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
const link = "[report](/deliver?path=%2Fexample%2Freport.pdf)";
const ready = { path: "/example/report.pdf", name: "report.pdf", status: "available", size: 1024,
  attachmentId: "11111111-1111-4111-8111-111111111111", expiresAtMs: Date.UTC(2100, 0, 1) };
function functionSource(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, name);
  const tail = source.slice(start);
  const next = tail.slice(1).search(/^(?:async )?function \w+\(/m);
  return next < 0 ? tail : tail.slice(0, next + 1);
}
function harness() {
  const document = recordingDocument();
  const frames = new Map();
  let sequence = 0, position = 0;
  const timeline = document.createElement("main");
  const height = (node) => node.querySelectorAll?.(".delivery-card").some((card) => card.dataset.state === "available") ? 600 : 160;
  const append = timeline.append.bind(timeline);
  timeline.append = (...nodes) => { for (const node of nodes) node.parentElement = timeline; append(...nodes); };
  timeline.clientHeight = 300;
  Object.defineProperties(timeline, {
    scrollHeight: { get: () => timeline.children.reduce((sum, node) => sum + height(node), 0) },
    scrollTop: { get: () => position, set: (top) => { position = Math.max(0, Math.min(top, timeline.scrollHeight - timeline.clientHeight)); } },
  });
  timeline.getBoundingClientRect = () => ({ top: 100, bottom: 400 });
  timeline.scrollTo = ({ top }) => { timeline.scrollTop = top; };
  const createElement = document.createElement;
  document.createElement = (tag) => {
    const node = createElement(tag);
    node.isConnected = true;
    node.getBoundingClientRect = () => {
      const index = timeline.children.indexOf(node);
      const top = 100 + timeline.children.slice(0, Math.max(0, index)).reduce((sum, child) => sum + height(child), 0) - timeline.scrollTop;
      return { top, bottom: top + height(node), height: height(node) };
    };
    return node;
  };
  const state = { taskRunning: true, lastSeq: 0, currentSessionId: "session", socket: {},
    assistantStreams: new Map(), assistantMessages: new Map(), pendingDeliveryItems: new Set(), deferredDeliveries: new Map(),
    pendingUserMessages: new Map(), commands: new Map(), historyGeneration: 0, liveAssistant: null };
  const elements = { timeline, historyLoader: document.createElement("div"), loadOlderButton: {}, approvalList: { replaceChildren() {} } };
  const context = vm.createContext({ document, state, elements, findDeliveryLinks, renderMarkdown, relabelDeliveryCards,
    t: grokRemoteI18n.t, localize: (value) => value,
    requestAnimationFrame(callback) { const id = ++sequence; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    appendToTimeline: (node) => timeline.append(node), hideEmpty() {}, hideThinking() {}, showThinking() {}, syncApprovalNotice() {},
    updateControls() {}, addTaskNote() {}, reloadAfterRewind() {}, clearCurrentSessionNotice() {}, loadAttachmentDraftForCurrentSession() {},
    upsertSession() {}, updateConversationTitle() {}, renderSessionList() {}, retryOutboxForCurrentSession() {}, addApproval() {},
    showNotice() {}, errorMessage: (error) => error.message,
  });
  for (const name of ["handleServerEvent", "addMessage", "createMessageElement", "appendAssistantDelta", "completeAssistant",
    "finishAssistant", "scheduleAssistantFrame", "animateAssistant", "renderAssistantMessage", "updateAssistantDeliveries", "settlePendingDeliveries",
    "renderHistory", "renderTasks", "preserveHistoryPosition", "isNearBottom", "scrollToBottom", "clearTimeline", "replayServerEvents",
    "applyOpenedSession", "applyResumedSessionInPlace"]) vm.runInContext(functionSource(name), context);
  return { state, document, timeline, frames, context,
    event: (event) => context.handleServerEvent(event),
    frame() { const entry = frames.entries().next().value; if (entry) { frames.delete(entry[0]); entry[1](); } },
    finishFrames() { for (let n = 0; frames.size && n < 500; n++) this.frame(); assert.equal(frames.size, 0); },
    message: (id) => state.assistantMessages.get(id)?.element ??
      [...state.assistantMessages.values()].find((record) => record.element.dataset.itemId === id)?.element,
    cards(id) { return descendants(this.message(id), "delivery-card"); },
  };
}

test("streaming stays plain text, then pending and final cards replace it before the turn ends", () => {
  const h = harness();
  h.event({ type: "message.delta", itemId: "a", text: link });
  assert.equal(h.cards("a").length, 0);
  h.event({ type: "message.completed", itemId: "a" }); h.finishFrames();
  assert.equal(h.cards("a")[0].dataset.state, "pending");
  assert.equal(h.message("a").querySelectorAll(".delivery-download").length, 0);
  h.event({ type: "message.updated", itemId: "a", deliveries: [ready] });
  assert.equal(h.state.taskRunning, true);
  assert.equal(h.cards("a")[0].dataset.state, "available");
  h.event({ type: "turn.status", status: "completed" });
  assert.equal(h.cards("a")[0].dataset.state, "available");
  assert.equal(h.state.pendingDeliveryItems.size, 0);
});

test("a delivery update during typing cancels its scheduled frames and renders the final text once", () => {
  const h = harness();
  h.event({ type: "message.delta", itemId: "a", text: `Long introduction ${link}` }); h.frame();
  assert.ok(h.frames.size);
  h.event({ type: "message.updated", itemId: "a", deliveries: [ready] });
  assert.equal(h.frames.size, 0);
  assert.equal(h.cards("a")[0].dataset.state, "available");
  h.event({ type: "message.completed", itemId: "a" }); h.finishFrames();
  assert.equal(h.cards("a")[0].dataset.state, "available");
});

test("delivery updates arriving before the element are deferred for live and historical messages", () => {
  for (const history of [false, true]) {
    const h = harness();
    h.event({ type: "message.updated", itemId: "a", deliveries: [ready] });
    assert.equal(h.state.deferredDeliveries.size, 1);
    if (history) h.context.renderTasks([{ status: "completed", items: [{ type: "message", role: "assistant", id: "a", text: link }] }]);
    else {
      h.event({ type: "message.delta", itemId: "a", text: link });
      h.event({ type: "message.completed", itemId: "a" }); h.finishFrames();
    }
    assert.equal(h.cards("a")[0].dataset.state, "available");
    assert.equal(h.state.deferredDeliveries.size, 0);
  }
});

for (const status of ["completed", "interrupted", "failed"]) test(`${status} clears waiting cards and settles unfinished typing`, () => {
  const h = harness();
  h.event({ type: "message.delta", itemId: "pending", text: link });
  h.event({ type: "message.completed", itemId: "pending" }); h.finishFrames();
  h.event({ type: "message.delta", itemId: "typing", text: link });
  h.event({ type: "turn.status", status });
  for (const id of ["pending", "typing"]) {
    assert.equal(h.cards(id).length, 0);
    assert.equal(h.message(id).children[0].children[0].children[0].tagName, "A");
  }
  assert.equal(h.state.pendingDeliveryItems.size, 0);
  assert.equal(h.frames.size, 0);
});

test("rewind clears waiting state and deferred results; switching sessions clears all delivery collections", () => {
  const h = harness();
  h.event({ type: "message.delta", itemId: "a", text: link });
  h.event({ type: "message.completed", itemId: "a" }); h.finishFrames();
  h.event({ type: "message.updated", itemId: "late", deliveries: [ready] });
  h.event({ type: "session.rewound" });
  assert.equal(h.state.pendingDeliveryItems.size, 0);
  assert.equal(h.state.deferredDeliveries.size, 0);
  h.context.clearTimeline();
  for (const name of ["assistantMessages", "assistantStreams", "pendingDeliveryItems", "deferredDeliveries"]) assert.equal(h.state[name].size, 0);
});

test("saved history shows final results, leaves legacy links ordinary, and paginated history never enters pending", () => {
  const h = harness();
  h.context.renderTasks([{ status: "completed", items: [
    { type: "message", role: "assistant", id: "saved", text: link, deliveries: [ready] },
    { type: "message", role: "assistant", id: "legacy", text: link },
    { type: "message", role: "user", id: "user", text: link, deliveries: [ready] },
  ] }]);
  assert.equal(h.cards("saved")[0].dataset.state, "available");
  assert.equal(h.cards("legacy").length, 0);
  assert.equal(h.state.assistantMessages.has("user"), false);
  assert.equal(h.state.pendingDeliveryItems.size, 0);
});

test("refresh while the native turn is complete but upload is active restores pending history and fills results by path", async () => {
  const h = harness();
  let resume;
  h.context.request = () => new Promise((resolve) => { resume = resolve; });
  const opening = h.context.applyOpenedSession({ session: { id: "session" }, activeTaskId: "remote-turn", lastSeq: 3, resumeAfterSeq: 0,
    tasks: [{ id: "native-turn", status: "completed", items: [{ type: "message", role: "assistant", id: "native-message", text: link }] }] });
  assert.equal(h.cards("native-message")[0].dataset.state, "pending");
  resume({ events: [
    { type: "turn.status", status: "running", seq: 1 },
    { type: "message.delta", itemId: "remote-message", text: link, seq: 2 },
    { type: "message.completed", itemId: "remote-message", seq: 3 },
    { type: "message.updated", itemId: "remote-message", deliveries: [ready], seq: 4 },
    { type: "turn.status", status: "completed", seq: 5 },
  ] });
  await opening;
  assert.equal(h.cards("native-message")[0].dataset.state, "available");
  assert.equal(h.cards("remote-message")[0].dataset.state, "available");
  assert.equal(h.state.pendingDeliveryItems.size, 0);
  assert.equal(h.state.lastSeq, 5);
});

test("history with several files accepts per-segment updates without leaving unmatched files stuck", () => {
  const h = harness();
  h.context.renderTasks([{ items: [{ type: "message", role: "assistant", id: "history", text: `${link} [other](/deliver?path=%2Fexample%2Fother.zip)` }] }], { pendingLastTurn: true });
  h.event({ type: "message.updated", itemId: "a", deliveries: [ready] });
  assert.deepEqual(h.cards("history").map((card) => card.dataset.state), ["available", "pending"]);
  h.event({ type: "message.updated", itemId: "b", deliveries: [{ path: "/example/other.zip", name: "other.zip", status: "failed", reason: "unavailable" }] });
  assert.deepEqual(h.cards("history").map((card) => card.dataset.state), ["available", "failed"]);
  assert.equal(h.state.pendingDeliveryItems.size, 0);
});

test("in-place reconnect replays final updates and clears stale pending state even when no events remain", async () => {
  const h = harness();
  h.event({ type: "message.delta", itemId: "a", text: link });
  h.event({ type: "message.completed", itemId: "a" }); h.finishFrames();
  h.context.request = async () => ({ events: [{ type: "message.updated", itemId: "a", deliveries: [ready], seq: 1 }, { type: "turn.status", status: "completed", seq: 2 }] });
  await h.context.applyResumedSessionInPlace({ session: { id: "session" }, activeTaskId: null });
  assert.equal(h.cards("a")[0].dataset.state, "available");
  const stale = harness();
  stale.event({ type: "message.delta", itemId: "a", text: link });
  stale.event({ type: "message.completed", itemId: "a" }); stale.finishFrames();
  stale.context.request = async () => ({ events: [] });
  await stale.context.applyResumedSessionInPlace({ session: { id: "session" }, activeTaskId: null });
  assert.equal(stale.cards("a").length, 0);
});

test("delivery refresh preserves the reading anchor and follows the bottom only when previously near it", () => {
  for (const near of [false, true]) {
    const h = harness();
    h.context.renderTasks([{ items: [0, 1, 2, 3, 4, 5].map((n) => ({ type: "message", role: "assistant", id: `a${n}`, text: link })) }]);
    h.timeline.scrollTop = near ? h.timeline.scrollHeight : 180;
    const before = h.timeline.scrollTop;
    h.event({ type: "message.updated", itemId: "a5", deliveries: [ready] });
    if (near) assert.equal(h.timeline.scrollTop, h.timeline.scrollHeight - h.timeline.clientHeight);
    else assert.equal(h.timeline.scrollTop, before);
  }
});

test("language changes relabel all delivery states through the page's relabel hook", () => {
  const h = harness();
  assert.match(functionSource("relabelInterface"), /relabelDeliveryCards\(elements.timeline\)/u);
  h.context.renderTasks([{ items: [{ type: "message", role: "assistant", id: "saved", text: link, deliveries: [ready] }] }]);
  try {
    grokRemoteI18n.set("en"); relabelDeliveryCards(h.timeline);
    assert.equal(h.message("saved").querySelector(".delivery-download").textContent, "Download");
  } finally { grokRemoteI18n.set("zh"); }
});


test("pagination cannot overwrite pending history when native message IDs repeat in other turns", () => {
  const h = harness();
  h.context.renderTasks([{ id: "current", items: [{ type: "message", role: "assistant", id: "assistant-1", text: link }] }], { pendingLastTurn: true });
  const current = h.message("assistant-1");
  assert.equal(descendants(current, "delivery-card")[0].dataset.state, "pending");
  h.context.renderTasks([{ id: "older", items: [{ type: "message", role: "assistant", id: "assistant-1", text: "old reply" }] }]);
  assert.equal(h.state.assistantMessages.size, 2);
  h.event({ type: "message.updated", itemId: "remote", deliveries: [ready] });
  assert.equal(descendants(current, "delivery-card")[0].dataset.state, "available");
  assert.equal(h.state.pendingDeliveryItems.size, 0);
});
