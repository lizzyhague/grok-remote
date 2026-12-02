import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("./app.js", import.meta.url), "utf8");
const connect = source.slice(source.indexOf("async function connect("), source.indexOf("function handleSocketMessage("));

function harness(fetch, search = "") {
  const sockets = [];
  const actions = [];
  const context = vm.createContext({
    t: (key) => ({
      "login.connecting": "正在连接……",
      "login.noResponse": "没有收到服务器响应。请求可能未到达服务器，或者连接在服务器响应前中断。请检查网络或代理设置后重试。",
      "login.required": "请登录。",
      "login.tokenInvalid": "访问令牌有误，请重新输入。",
      "login.unavailable": "登录服务暂时不可用。",
      "login.hostUnreachable": "无法连接到主机。",
    })[key] ?? key,
    fetch, URL, URLSearchParams,
    window: { clearTimeout() {} },
    location: { protocol: "https:", host: "example.com", origin: "https://example.com", search,
      replace: (href) => actions.push(["redirect", href]) },
    state: { connectAttempt: 0, currentSessionId: "session-1", projectId: "project-1", lastSessionRefreshAt: Date.now() },
    elements: { tokenInput: { value: "" }, loginStatus: {} },
    closeSocket() { context.state.socket = null; },
    showLogin: () => actions.push(["login"]),
    showApp: () => actions.push(["app"]),
    setConnectionStatus() {},
    updateControls() {},
    flushQueuedAttachments: async () => {},
    scheduleReconnect: () => actions.push(["retry"]),
    errorMessage: (error) => error.message,
    loadProjects: async () => actions.push(["projects"]),
    ensureSlashMenu: async () => {},
    replayServerEvents() {}, loadSessions: async () => {}, retryOutboxForCurrentSession: async () => {},
    restoreSessionAfterReconnect: async (id) => actions.push(["restore", id]),
    rejectPending() {}, handleSocketMessage() {},
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      listeners = {};
      constructor(url) { this.url = url; sockets.push(this); }
      addEventListener(name, listener) { this.listeners[name] = listener; }
    },
  });
  context.setLoginStatus = (text) => { context.elements.loginStatus.textContent = text; };
  vm.runInContext(connect, context);
  return { context, sockets, actions };
}

test("cookie login opens WebSocket without an auth frame, reconnect restores the session", async () => {
  const requests = [];
  const { context, sockets, actions } = harness(async (url, options) => {
    requests.push({ url, options });
    return new Response("{}", { status: 200 });
  });
  await context.connect("test-credential");
  assert.equal(requests[0].url, "/auth/login");
  assert.equal(JSON.parse(requests[0].options.body).token, "test-credential");
  assert.equal(context.elements.tokenInput.value, "");
  sockets[0].listeners.open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(actions.some(([action, id]) => action === "restore" && id === "session-1"));
  await context.connect();
  assert.equal(requests.length, 1);
  const before = actions.length;
  sockets[0].listeners.close();
  assert.equal(actions.length, before, "stale connection must not reconnect");
});

test("missing cookies prompt login and do not enter a reconnect loop", async () => {
  const { context, sockets, actions } = harness(async () => new Response(null, { status: 401 }));
  await context.connect();
  assert.equal(sockets.length, 0);
  assert.equal(context.state.reconnectEnabled, false);
  assert.deepEqual(actions, [["login"]]);
});

test("network failures report that the server did not respond", async () => {
  const { context, sockets } = harness(async () => {
    throw new TypeError("Failed to fetch");
  });
  await context.connect("test-credential");
  assert.equal(sockets.length, 0);
  assert.equal(
    context.elements.loginStatus.textContent,
    "没有收到服务器响应。请求可能未到达服务器，或者连接在服务器响应前中断。请检查网络或代理设置后重试。",
  );
});

test("successful login returns to a same-origin viewer only", async () => {
  for (const target of ["/view?path=demo%2Fnote.md", "https://attacker.example/view?path=note.md", "//attacker.example/view?path=note.md"]) {
    const { context, actions } = harness(async () => new Response("{}"), `?${new URLSearchParams({ returnTo: target })}`);
    await context.connect();
    assert.equal(actions.some(([action]) => action === "redirect"), target.startsWith("/view?"));
  }
});


test("skipped authentication checks an early close for 401 and stops reconnecting", async () => {
  const h = harness(async () => new Response(null, { status: 401 }));
  h.context.state.hasAuthenticatedOnce = true;
  await h.context.connect();
  await h.sockets[0].listeners.close();
  assert.equal(h.context.state.reconnectEnabled, false);
  assert.equal(h.context.state.hasAuthenticatedOnce, false);
});

test("session renewal runs at six hours and stale 401 responses cannot log out a new connection", async () => {
  let finish;
  const h = harness(() => new Promise((resolve) => { finish = resolve; }));
  h.context.state.lastSessionRefreshAt = 0;
  const pending = h.context.refreshSession(h.context.state.connectAttempt);
  h.context.state.connectAttempt++;
  finish(new Response(null, { status: 401 }));
  await pending;
  assert.notEqual(h.context.state.reconnectEnabled, false);
  let calls = 0;
  h.context.fetch = async () => { calls++; return new Response("{}"); };
  h.context.state.lastSessionRefreshAt = Date.now();
  await h.context.refreshSession(h.context.state.connectAttempt);
  assert.equal(calls, 0);
  h.context.state.lastSessionRefreshAt -= 6 * 60 * 60_000;
  await h.context.refreshSession(h.context.state.connectAttempt);
  assert.equal(calls, 1);
});

test("foreground probes deduplicate and reconnect immediately after failure", async () => {
  const h = harness(async () => new Response("{}"));
  h.context.state.reconnectEnabled = true;
  h.context.state.hasAuthenticatedOnce = true;
  await h.context.connect();
  h.context.state.connecting = false;
  h.context.state.lastSocketActivityAt = Date.now() - 5000;
  let fail;
  let probes = 0;
  h.context.request = (type, _fields, timeout) => {
    assert.equal(type, "connection.ping");
    assert.equal(timeout, 4000);
    probes++;
    return new Promise((_resolve, reject) => { fail = reject; });
  };
  const probe = h.context.recoverForegroundConnection();
  await h.context.recoverForegroundConnection();
  assert.equal(probes, 1);
  fail(new Error("timeout"));
  await probe;
  assert.equal(h.sockets.length, 2);
});
