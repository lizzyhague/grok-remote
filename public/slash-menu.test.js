import assert from "node:assert/strict";
import test from "node:test";

import "./i18n.test-support.js";

globalThis.window = {};
const { SlashCommandMenu } = await import("./slash-menu.js");

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.children = [];
    this._attributes = new Map();
    this._listeners = new Map();
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node.tagName === "#fragment") {
        this.append(...node.children);
        continue;
      }
      this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(type, listener) {
    const listeners = this._listeners.get(type) ?? [];
    listeners.push(listener);
    this._listeners.set(type, listeners);
  }

  click() {
    for (const listener of this._listeners.get("click") ?? []) listener();
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  setAttribute(name, value) {
    this._attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this._attributes.get(name) ?? null;
  }

  scrollIntoView() {}
}

class FakeDocument {
  constructor() {
    this.activeElement = null;
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  createDocumentFragment() {
    return new FakeElement("#fragment", this);
  }
}

function domSetup(options = {}) {
  const document = new FakeDocument();
  globalThis.document = document;
  const calls = [];
  const confirms = [];
  const input = document.createElement("textarea");
  input.value = "草稿";
  const element = document.createElement("div");
  element.hidden = true;
  const shortcutButton = document.createElement("button");
  const menu = new SlashCommandMenu({
    input,
    element,
    confirm: async (message, confirmOptions) => {
      confirms.push({ message, options: confirmOptions });
      return options.confirm ? options.confirm(message, confirmOptions) : true;
    },
    context: options.context,
    request: async (type, args) => {
      calls.push({ type, args });
      return type === "commands.list" ? { commands: [
        { name: "compact", title: "压缩会话", description: "压缩", action: "confirm", confirmation: "确认压缩？" },
        { name: "rewind", title: "回退一轮", description: "回退", action: "confirm", confirmation: "确认回退？" },
      ] } : {};
    },
    onResult() {},
    onError: (error) => assert.fail(error),
    onBusy() {},
    onInputChanged() {},
  });
  return { document, input, element, shortcutButton, menu, calls, confirms };
}

test("confirm commands use async confirm dialog and execute on confirmation", async () => {
  const { input, element, shortcutButton, menu, calls, confirms } = domSetup();
  await menu.load();

  input.value = "/com";
  menu.handleInput();
  assert.equal(element.hidden, false);
  menu._visibleItems[0].click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element.hidden, true);
  assert.equal(input.value, "");
  assert.deepEqual(confirms[0], { message: "确认压缩？", options: { title: "压缩会话" } });
  assert.equal(calls.at(-1).args.command, "compact");

  input.value = "草稿";
  await menu.runShortcut("rewind", null, shortcutButton);
  assert.equal(input.value, "草稿");
  assert.deepEqual(confirms[1], { message: "确认回退？", options: { title: "回退一轮" } });
  assert.equal(calls.at(-1).args.command, "rewind");
});

test("cancelling confirmation restores focus to the input or shortcut trigger", async () => {
  const { document, input, element, shortcutButton, menu, calls } = domSetup({
    confirm: async () => false,
  });
  await menu.load();

  input.value = "/com";
  menu.handleInput();
  const compactItem = menu._visibleItems[0];
  compactItem.focus();
  compactItem.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element.hidden, true);
  assert.equal(document.activeElement, input);
  assert.equal(input.value, "/com");

  document.activeElement = null;
  await menu.submit("/compact");
  assert.equal(document.activeElement, input);

  document.activeElement = null;
  await menu.runShortcut("rewind", null, shortcutButton);
  assert.equal(document.activeElement, shortcutButton);

  shortcutButton.disabled = true;
  document.activeElement = null;
  await menu.runShortcut("rewind", null, shortcutButton);
  assert.equal(document.activeElement, input);

  assert.equal(calls.filter((call) => call.type === "command.run").length, 0);
});

test("changing session or becoming blocked during confirmation aborts execution", async () => {
  let activeSessionId = "session-1";
  let blocked = false;
  let resolveConfirm;
  const { element, shortcutButton, menu, calls } = domSetup({
    confirm: () => new Promise((resolve) => { resolveConfirm = resolve; }),
    context: () => ({ projectId: "project-1", sessionId: activeSessionId, blocked }),
  });
  await menu.load();

  const switched = menu.runShortcut("rewind", null, shortcutButton);
  assert.equal(element.hidden, true);
  activeSessionId = "session-2";
  resolveConfirm(true);
  await switched;

  const busyWhileOpen = menu.submit("/compact");
  blocked = true;
  resolveConfirm(true);
  await busyWhileOpen;

  assert.equal(calls.filter((call) => call.type === "command.run").length, 0);
});
