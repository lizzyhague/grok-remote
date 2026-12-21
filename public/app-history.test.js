import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
const pagination = source.slice(source.indexOf("function renderHistory("), source.indexOf("async function sendOrStop("));
const scrolling = source.slice(source.indexOf("function isNearBottom("), source.indexOf("function showLogin("));
const clearing = source.slice(source.indexOf("function clearTimeline("), source.indexOf("function showEmpty("));
const opening = source.slice(source.indexOf("function applyOpenedSession("), source.indexOf("function setSessionView("));

class Row {
  constructor(timeline, id, height = 180) {
    this.timeline = timeline;
    this.id = id;
    this.height = height;
    this.parentElement = null;
    this.isHidden = false;
  }
  get hidden() { return this.isHidden; }
  set hidden(value) { this.timeline.mutate(() => { this.isHidden = value; }); }
  getBoundingClientRect() {
    if (this.hidden) return { top: 0, bottom: 0, height: 0 };
    const before = this.timeline.children.slice(0, this.timeline.children.indexOf(this));
    const offset = before.reduce((sum, node) => sum + (node.hidden ? 0 : node.height), 0);
    const top = 100 + offset - this.timeline.scrollTop;
    return { top, bottom: top + this.height, height: this.height };
  }
  after(node) {
    this.timeline.mutate(() => {
      this.timeline.children = this.timeline.children.filter((child) => child !== node);
      this.timeline.children.splice(this.timeline.children.indexOf(this) + 1, 0, node);
      node.parentElement = this.timeline;
    });
  }
}

class Timeline {
  children = [];
  clientHeight = 300;
  top = 0;
  pendingScroll = undefined;
  constructor(nativeAnchoring, smooth) { this.nativeAnchoring = nativeAnchoring; this.smooth = smooth; }
  get scrollHeight() { return this.children.reduce((sum, node) => sum + (node.hidden ? 0 : node.height), 0); }
  get scrollTop() { return this.top; }
  set scrollTop(value) {
    if (this.smooth) this.pendingScroll = value;
    else this.top = this.clamp(value);
  }
  clamp(value) { return Math.max(0, Math.min(value, Math.max(0, this.scrollHeight - this.clientHeight))); }
  getBoundingClientRect() { return { top: 100, bottom: 400 }; }
  visible() {
    const node = this.children.find((row) => {
      const rect = row.getBoundingClientRect();
      return row !== this.loader && rect.height > 0 && rect.bottom > 100 && rect.top < 400;
    });
    return node ? { node, offset: node.getBoundingClientRect().top } : null;
  }
  mutate(change) {
    const anchor = this.nativeAnchoring ? this.visible() : null;
    change();
    this.top = this.clamp(this.top);
    if (anchor?.node.parentElement === this) this.top = this.clamp(this.top + anchor.node.getBoundingClientRect().top - anchor.offset);
  }
  append(node) { this.mutate(() => { node.parentElement = this; this.children.push(node); }); }
  replaceChildren() {
    this.mutate(() => {
      for (const node of this.children) node.parentElement = null;
      this.children = [];
    });
  }
  scrollTo({ top, behavior }) {
    assert.equal(behavior, "instant");
    this.top = this.clamp(top);
    this.pendingScroll = undefined;
  }
}

function harness({ nativeAnchoring = false, smooth = false, hasOlder = true } = {}) {
  const timeline = new Timeline(nativeAnchoring, smooth);
  const loader = new Row(timeline, "loader", 32);
  timeline.loader = loader;
  timeline.append(loader);
  const button = { disabled: false, label: "timeline.loadOlder",
    get textContent() { return this.label; },
    set textContent(value) {
      this.label = value;
      timeline.mutate(() => { loader.height = value === "timeline.loadingOlder" ? 44 : 32; });
    },
  };
  const requests = [];
  const pending = [];
  const notices = [];
  let resolve, reject;
  const state = {
    projectId: "project", currentSessionId: "session", socket: {}, historyGeneration: 1, replayingEvents: false,
    assistantStreams: new Map(), commands: new Map(), pendingUserMessages: new Map(), slashMenu: { close() {} },
  };
  const context = vm.createContext({
    state, elements: { timeline, historyLoader: loader, loadOlderButton: button, approvalList: { replaceChildren() {} } },
    t: key => key,
    TEMPORARY_ERROR: {}, errorMessage: error => error.message,
    showNotice: message => notices.push(message),
    hideThinking() {}, clearCurrentSessionNotice() {}, loadAttachmentDraftForCurrentSession() {},
    upsertSession() {}, renderSessionList() {}, updateConversationTitle() {}, syncApprovalNotice() {},
    updateControls() {}, retryOutboxForCurrentSession() {},
    request: (type, payload) => {
      requests.push({ type, payload });
      return new Promise((yes, no) => { resolve = yes; reject = no; pending.push({ resolve, reject }); });
    },
    addMessage: (_role, _text, id) => { timeline.append(new Row(timeline, id)); context.scrollToBottom(false); },
    addTaskNote: text => {
      const note = new Row(timeline, null, 40);
      note.text = text;
      timeline.append(note);
      context.scrollToBottom(false);
    },
  });
  vm.runInContext(pagination + scrolling + clearing + opening, context);
  for (let n = 0; n < 6; n++) context.addMessage("assistant", "reply", `old-${n}`);
  timeline.top = 25;
  return {
    context, state, timeline, loader, button, requests, pending, notices,
    load: () => context.loadOlderHistory(),
    finish: (tasks = [{ items: [
      { type: "message", role: "user", text: "earlier", id: "earlier-0" },
      { type: "message", role: "assistant", text: "reply", id: "earlier-1" },
    ] }]) => resolve({ tasks, hasOlder }),
    fail: error => reject(error),
  };
}

for (const nativeAnchoring of [false, true]) {
  for (const smooth of [false, true]) {
    test(`history keeps the visible message fixed (browser anchoring ${nativeAnchoring}, smooth ${smooth})`, async () => {
      const h = harness({ nativeAnchoring, smooth });
      const before = h.timeline.visible();
      const loading = h.load();
      assert.equal(before.node.getBoundingClientRect().top, before.offset, "loading label must not shift the message");
      h.finish();
      await loading;
      assert.equal(before.node.getBoundingClientRect().top, before.offset);
      assert.equal(h.timeline.pendingScroll, undefined);
      assert.equal(h.button.disabled, false);
      assert.deepEqual(h.timeline.children.slice(1, 4).map(node => node.id), ["earlier-0", "earlier-1", "old-0"]);
    });
  }
}

test("history uses the latest reading position and leaves messages received while waiting at the end", async () => {
  const h = harness({ nativeAnchoring: true, smooth: true });
  const loading = h.load();
  h.timeline.top = 370;
  h.context.addMessage("assistant", "new reply", "live");
  const before = h.timeline.visible();
  assert.ok(before.offset < 100);
  h.finish();
  await loading;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  assert.equal(h.timeline.children.at(-1).id, "live");
  assert.equal(h.timeline.pendingScroll, undefined);
});

test("the last history page preserves the visible message when the loader disappears", async () => {
  const h = harness({ nativeAnchoring: true, smooth: true, hasOlder: false });
  const before = h.timeline.visible();
  const loading = h.load();
  h.finish();
  await loading;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  assert.equal(h.loader.hidden, true);
});

test("zero-height messages are ignored when choosing the visible anchor", async () => {
  const h = harness({ smooth: true });
  h.timeline.children[1].height = 0;
  const before = h.timeline.visible();
  assert.equal(before.node.id, "old-1");
  const loading = h.load();
  h.finish();
  await loading;
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
});

test("history with no visible message keeps the scroll offset without animation", async () => {
  const h = harness({ smooth: true });
  h.timeline.children = [h.loader];
  h.timeline.top = 0;
  const loading = h.load();
  h.finish();
  await loading;
  assert.equal(h.timeline.scrollTop, 0);
  assert.equal(h.timeline.pendingScroll, undefined);
});

test("a visible task note without a message id remains fixed while history and error notes are staged", async () => {
  const h = harness({ nativeAnchoring: true, smooth: true });
  const note = new Row(h.timeline, null, 500);
  h.timeline.append(note);
  h.timeline.top = h.timeline.scrollHeight - h.timeline.clientHeight;
  const before = h.timeline.visible();
  assert.equal(before.node, note);
  const loading = h.load();
  h.finish([{ items: [], status: "interrupted", error: "failed" }]);
  await loading;
  assert.equal(note.getBoundingClientRect().top, before.offset);
  assert.equal(h.timeline.pendingScroll, undefined);
});

test("history keeps messages, explicit notes and interrupted-task errors in their original order", async () => {
  const h = harness({ nativeAnchoring: true, smooth: true });
  const before = h.timeline.visible();
  const loading = h.load();
  h.finish([{ items: [
    { type: "message", role: "assistant", text: "earlier reply", id: "earlier" },
    { type: "note", text: "step note" },
  ], status: "interrupted", error: "stopped" }]);
  await loading;
  assert.deepEqual(h.timeline.children.slice(1, 5).map(node => node.id), ["earlier", null, null, "old-0"]);
  assert.deepEqual(h.timeline.children.slice(2, 4).map(node => node.text), ["step note", "stopped"]);
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  assert.equal(h.timeline.pendingScroll, undefined);
});

test("failed history requests keep the reading position and allow retry", async () => {
  const h = harness({ nativeAnchoring: true, smooth: true });
  const before = h.timeline.visible();
  const failed = h.load();
  h.fail(new Error("offline"));
  await failed;
  assert.deepEqual(h.notices, ["offline"]);
  assert.equal(h.button.disabled, false);
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
  const retry = h.load();
  h.finish();
  await retry;
  assert.equal(h.requests.length, 2);
  assert.equal(before.node.getBoundingClientRect().top, before.offset);
});

for (const changed of ["projectId", "currentSessionId", "socket", "historyGeneration"]) {
  test(`a late history response cannot change a newer view after ${changed} changes`, async () => {
    const h = harness({ smooth: true });
    const loading = h.load();
    h.state[changed] = changed === "historyGeneration" ? 2 : changed === "socket" ? {} : "other";
    h.button.disabled = true;
    h.button.textContent = "another view";
    h.timeline.top = 100;
    h.finish();
    await loading;
    assert.equal(h.timeline.children.some(node => node.id === "earlier-0"), false);
    assert.equal(h.timeline.scrollTop, 100);
    assert.equal(h.button.disabled, true);
    assert.equal(h.button.textContent, "another view");
  });
}

test("a late history failure does not show a notice in another session", async () => {
  const h = harness();
  const loading = h.load();
  h.state.currentSessionId = "other";
  h.button.disabled = true;
  h.fail(new Error("old session failed"));
  await loading;
  assert.deepEqual(h.notices, []);
  assert.equal(h.button.disabled, true);
});

for (const nextSession of ["new-session", "session"]) {
  for (const oldOutcome of ["success", "failure"]) {
    for (const oldFinishesFirst of [false, true]) {
      test(`opening ${nextSession} resets the shared history button (old ${oldOutcome}, finishes first ${oldFinishesFirst})`, async () => {
        const h = harness({ nativeAnchoring: true, smooth: true });
        const sharedButton = h.button;
        const oldLoading = h.load();
        assert.equal(sharedButton.disabled, true);
        assert.equal(sharedButton.textContent, "timeline.loadingOlder");

        await h.context.applyOpenedSession({
          session: { id: nextSession }, hasOlder: true,
          tasks: [{ items: [{ type: "message", id: "new-0", role: "assistant", text: "new session" }] }],
        });
        assert.equal(h.context.elements.loadOlderButton, sharedButton);
        assert.equal(sharedButton.disabled, false, "rendering the new session must unlock the reused button");
        assert.equal(sharedButton.textContent, "timeline.loadOlder");

        const finishOld = async () => {
          if (oldOutcome === "failure") h.pending[0].reject(new Error("old request failed"));
          else h.pending[0].resolve({ tasks: [{ items: [
            { type: "message", id: "obsolete", role: "assistant", text: "old history" },
          ] }], hasOlder: false });
          await oldLoading;
        };
        if (oldFinishesFirst) {
          await finishOld();
          assert.equal(sharedButton.disabled, false);
          assert.equal(sharedButton.textContent, "timeline.loadOlder");
        }

        const newLoading = h.load();
        assert.equal(h.requests.length, 2, "the new session must be able to request its own history");
        assert.equal(h.state.currentSessionId, nextSession);
        if (!oldFinishesFirst) await finishOld();
        assert.equal(sharedButton.disabled, true, "the old request must not unlock a new pending request");
        assert.equal(sharedButton.textContent, "timeline.loadingOlder");
        assert.equal(h.loader.hidden, false);
        assert.deepEqual(h.notices, []);

        h.finish([{ items: [{ type: "message", id: "new-older", role: "user", text: "earlier in new session" }] }]);
        await newLoading;
        assert.equal(sharedButton.disabled, false);
        assert.equal(sharedButton.textContent, "timeline.loadOlder");
        assert.deepEqual(h.timeline.children.slice(1).map(node => node.id), ["new-older", "new-0"]);
      });
    }
  }
}

test("history rejects duplicate older-page requests", async () => {
  const h = harness();
  const loading = h.load();
  await h.load();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests[0])), {
    type: "history.older",
  });
  h.finish();
  await loading;
});

test("history does not load without an open session", async () => {
  const h = harness();
  h.state.currentSessionId = null;
  await h.load();
  assert.equal(h.requests.length, 0);
});
