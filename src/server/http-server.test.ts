import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { CommandRunner } from "../commands/runner.ts";
import { GrokSessionDisk } from "../sessions/disk.ts";
import { RemoteSessionStore } from "../sessions/store.ts";
import { TurnRuntime } from "../turns/runtime.ts";
import type { BrowserConnectionServices } from "./connection.ts";
import { RemoteWebSocketServer } from "./http-server.ts";
import { PresenceTracker } from "./presence.ts";
import { ProjectTaskLocks } from "./project-locks.ts";
import type { OpenedSession, SessionPage } from "../sessions/service.ts";

// Service startup publishes and prunes frontend snapshots; tests use a temporary public/ copy and leave deployed .web-assets untouched.
const WEB_ROOT = await mkdtemp(path.join(tmpdir(), "grok-http-public-"));
after(() => rm(WEB_ROOT, { recursive: true, force: true }));
await cp(fileURLToPath(new URL("../../public/", import.meta.url)), WEB_ROOT, {
  recursive: true,
  filter: (source) => path.basename(source) !== ".web-assets",
});

test("serves health and authenticated WebSocket only on loopback", async () => {
  const harness = emptyServices();
  const { services } = harness;
  const server = new RemoteWebSocketServer({
    token: "test-secret-token-value-32chars!!",
    services,
    webRoot: WEB_ROOT,
  });
  const address = await server.listen(0);
  const cookie = await loginCookie(`http://${address.host}:${address.port}`);
  const webSocket = new WebSocket(`ws://${address.host}:${address.port}/ws`, { headers: { cookie } });
  const opened = once(webSocket, "open");

  try {
    const health = await fetch(`http://${address.host}:${address.port}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const page = await fetch(`http://${address.host}:${address.port}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Grok Remote/);
    assert.match(html, /\/assets\/[a-f0-9]{64}\/app\.js/u);
    assert.match(html, /<meta name="grok-remote-assets"/u);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(page.headers.get("cache-control") ?? "", /no-cache/u);

    const worker = await fetch(`http://${address.host}:${address.port}/sw.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get("cache-control") ?? "", /no-cache/u);
    assert.equal(worker.headers.get("service-worker-allowed"), "/");

    for (const asset of [
      "/boot.js",
      "/strings.js",
      "/i18n.js",
      "/display-timezone.js",
      "/confirm-dialog.js",
      "/markdown.js",
      "/delivery-card.js",
      "/notice.js",
      "/selection-bar.js",
      "/slash-menu.js",
    ]) {
      const response = await fetch(`http://${address.host}:${address.port}${asset}`);
      assert.equal(response.status, 200, `${asset} should be served`);
    }

    for (const asset of ["/icon-192.png", "/icon-512.png", "/icon-512-maskable.png"]) {
      const response = await fetch(`http://${address.host}:${address.port}${asset}`);
      assert.equal(response.status, 200, `${asset} should be served`);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.deepEqual(
        [...new Uint8Array(await response.arrayBuffer()).slice(0, 8)],
        [137, 80, 78, 71, 13, 10, 26, 10],
      );
    }

    const missing = await fetch(`http://${address.host}:${address.port}/not-a-file`);
    assert.equal(missing.status, 404);

    await withTimeout(opened, "opening WebSocket");
    webSocket.send(JSON.stringify({
      type: "projects.list",
      requestId: "projects-1",
    }));
    const authMessage = await withTimeout(once(webSocket, "message"), "waiting for authentication response");
    const auth = JSON.parse(String(authMessage[0])) as { ok: boolean };
    assert.equal(auth.ok, true);
    assert.equal(address.host, "127.0.0.1");
  } finally {
    if (webSocket.readyState !== WebSocket.CLOSED) webSocket.close();
    await withTimeout(server.close(), "closing server");
    await harness.turns.dispose();
    services.presence.dispose();
  }
});

test("static pages default to no embedding and accept configured frame ancestors", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "grok-frame-policy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const note = path.join(root, "note.md");
  await writeFile(note, "# Note");
  for (const frameAncestors of [undefined, [], ["https://SHELL.example.com:443", "https://shell.example.com", "http://localhost:8080"]]) {
    const harness = emptyServices();
    const server = new RemoteWebSocketServer({
      webRoot: WEB_ROOT, token: "test-secret-token-value-32chars!!", services: harness.services, fileRoots: [root],
      ...(frameAncestors ? { frameAncestors } : {}),
    });
    try {
      const address = await server.listen(0);
      const base = `http://${address.host}:${address.port}`;
      const expected = frameAncestors?.length
        ? "frame-ancestors https://shell.example.com http://localhost:8080"
        : "frame-ancestors 'none'";
      for (const method of ["GET", "HEAD"]) {
        for (const resource of ["/", "/view", "/app.js"]) {
          const response = await fetch(`${base}${resource}`, { method });
          assert.equal(response.status, 200);
          const directives = response.headers.get("content-security-policy")!.split("; ");
          assert.ok(directives.includes(expected));
          assert.ok(directives.includes("script-src 'self'"));
          assert.ok(directives.includes("object-src 'none'"));
        }
      }
      const cookie = await loginCookie(base);
      const raw = await fetch(`${base}/raw?${new URLSearchParams({ path: note })}`, { headers: { cookie } });
      assert.equal(raw.status, 200);
      assert.equal(raw.headers.get("content-security-policy"), "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      if (frameAncestors?.length) {
        const login = await fetch(`${base}/auth/login`, {
          method: "POST", headers: { origin: "https://shell.example.com", "content-type": "application/json" },
          body: JSON.stringify({ token: "test-secret-token-value-32chars!!" }),
        });
        assert.equal(login.status, 403);
        const socket = new WebSocket(`ws://${address.host}:${address.port}/ws`, { headers: { cookie, origin: "https://shell.example.com" } });
        await assert.rejects(withTimeout(once(socket, "open"), "rejecting frame origin for WebSocket"), /403/u);
      }
    } finally {
      await server.close();
      await harness.turns.dispose();
      harness.services.presence.dispose();
    }
  }
});

test("RemoteWebSocketServer validates frame ancestors before opening listeners", async (t) => {
  const harness = emptyServices();
  t.after(async () => { await harness.turns.dispose(); harness.services.presence.dispose(); });
  for (const origin of ["*", "https://*.example.com", "https://%2a.example.com", "https://shell.example.com/path", "https://shell.example.com;", "https://shell.example.com\r\nX-Test: injected"]) {
    assert.throws(() => new RemoteWebSocketServer({
      token: "test-secret-token-value-32chars!!", services: harness.services, frameAncestors: [origin],
    }), /GROK_REMOTE_FRAME_ANCESTORS/u);
  }
});

test("only accepts WebSocket upgrades from its own page", async () => {
  const harness = emptyServices();
  const { services } = harness;
  const server = new RemoteWebSocketServer({
    token: "test-secret-token-value-32chars!!",
    services,
    webRoot: WEB_ROOT,
    allowedOrigins: ["https://vps.example.ts.net"],
  });
  const address = await server.listen(0);
  const url = `ws://${address.host}:${address.port}/ws`;
  const cookie = await loginCookie(`http://${address.host}:${address.port}`);

  try {
    const attacker = new WebSocket(url, {
      headers: { cookie, origin: "https://attacker.example" },
    });
    const rejected = await withTimeout(
      once(attacker, "error").then(() => "rejected" as const),
      "waiting for cross-origin connection rejection",
    );
    assert.equal(rejected, "rejected");

    const sameOrigin = new WebSocket(url, {
      headers: { cookie, origin: `http://${address.host}:${address.port}` },
    });
    await withTimeout(once(sameOrigin, "open"), "opening same-origin WebSocket");
    sameOrigin.close();

    const proxied = new WebSocket(url, {
      headers: { cookie, origin: "https://vps.example.ts.net" },
    });
    await withTimeout(once(proxied, "open"), "opening WebSocket from an allowed origin");
    proxied.close();

    const headless = new WebSocket(url, { headers: { cookie } });
    await withTimeout(once(headless, "open"), "opening WebSocket without an Origin");
    headless.close();
  } finally {
    await withTimeout(server.close(), "closing server");
    await harness.turns.dispose();
    services.presence.dispose();
  }
});

test("streams same-origin uploads through the shared upload adapter", async () => {
  const harness = emptyServices();
  const received: Buffer[] = [];
  const server = new RemoteWebSocketServer({
    token: "test-secret-token-value-32chars!!",
    services: harness.services,
    webRoot: WEB_ROOT,
    uploads: {
      async upload(ticket, contentLength, source) {
        assert.equal(ticket, "ticket-secret");
        assert.equal(contentLength, 5);
        for await (const chunk of source) received.push(Buffer.from(chunk));
        return {
          id: "attachment-1",
          caller: "grok",
          projectId: "projects/demo",
          sessionId: "session-1",
          originalName: "note.txt",
          declaredMime: "text/plain",
          detectedMime: "text/plain",
          kind: "file",
          size: 5,
          sha256: "test",
          createdAtMs: 1,
          expiresAtMs: 2,
        };
      },
    },
  });
  const address = await server.listen(0);
  const origin = `http://${address.host}:${address.port}`;
  const cookie = await loginCookie(origin);
  try {
    const uploaded = await fetch(`${origin}/attachments/upload`, {
      method: "POST",
      headers: { cookie, origin, "x-upload-ticket": "ticket-secret" },
      body: Buffer.from("hello"),
    });
    assert.equal(uploaded.status, 201);
    const body = await uploaded.json() as { attachment: Record<string, unknown> };
    assert.equal(body.attachment.id, "attachment-1");
    assert.equal("path" in body.attachment, false);
    assert.equal(Buffer.concat(received).toString("utf8"), "hello");

    const crossOrigin = await fetch(`${origin}/attachments/upload`, {
      method: "POST",
      headers: {
        origin: "https://attacker.example",
        "x-upload-ticket": "ticket-secret",
      },
      body: Buffer.from("hello"),
    });
    assert.equal(crossOrigin.status, 403);
  } finally {
    await withTimeout(server.close(), "closing server");
    await harness.turns.dispose();
    harness.services.presence.dispose();
  }
});

test("HTTP login, protected routes and WebSocket use the same persistent cookie", async (t) => {
  const harness = emptyServices();
  const token = "test-secret-token-value-32chars!!";
  let server = new RemoteWebSocketServer({ token, services: harness.services, webRoot: WEB_ROOT });
  t.after(async () => {
    await server.close();
    await harness.turns.dispose();
    harness.services.presence.dispose();
  });
  let address = await server.listen(0);
  let origin = `http://${address.host}:${address.port}`;
  const protectedRaw = `/raw?${new URLSearchParams({ path: path.join(tmpdir(), "note.md") })}`;
  for (const route of ["/auth/session", protectedRaw, "/attachments/upload"]) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const noCookie = new WebSocket(`ws://${address.host}:${address.port}/ws`);
  assert.match(String((await once(noCookie, "error"))[0]), /401/);
  const forged = new WebSocket(`ws://${address.host}:${address.port}/ws`, {
    headers: { cookie: "grok-remote-session=forged" },
  });
  assert.match(String((await once(forged, "error"))[0]), /401/);
  for (const [body, status] of [["{", 400], [JSON.stringify({ token: "wrong" }), 401],
    [JSON.stringify({ token: "x".repeat(17000) }), 413]] as const) {
    const response = await fetch(`${origin}/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("set-cookie"), null);
  }
  const crossSite = await fetch(`${origin}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://attacker.example" },
    body: JSON.stringify({ token }),
  });
  assert.equal(crossSite.status, 403);
  const cookie = await loginCookie(origin);
  await server.close();
  server = new RemoteWebSocketServer({ token, services: harness.services, webRoot: WEB_ROOT });
  address = await server.listen(0);
  origin = `http://${address.host}:${address.port}`;
  const session = await fetch(`${origin}/auth/session`, { headers: { cookie } });
  assert.equal(session.status, 200);
  assert.ok(session.headers.get("set-cookie")?.startsWith(cookie));
  const socket = new WebSocket(`ws://${address.host}:${address.port}/ws`, { headers: { cookie } });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "projects.list", requestId: "p" }));
  assert.equal(JSON.parse(String((await once(socket, "message"))[0])).ok, true);
  socket.close();
  await server.close();
  server = new RemoteWebSocketServer({ token: `${token}-changed`, services: harness.services, webRoot: WEB_ROOT });
  address = await server.listen(0);
  const revoked = await fetch(`http://${address.host}:${address.port}/auth/session`, { headers: { cookie } });
  assert.equal(revoked.status, 401);
});

test("raw serves only caged markdown and images with sandbox headers; view assets are available", async (t) => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "grok-http-files-")));
  const root = path.join(temp, "root");
  await mkdir(root);
  await writeFile(path.join(root, "文档 # ? %.md"), "# Hello\n<script>alert(1)</script>");
  await writeFile(path.join(root, "image.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await writeFile(path.join(root, "config.json"), "{}");
  await writeFile(path.join(temp, "outside.md"), "outside");
  await symlink(path.join(temp, "outside.md"), path.join(root, "escape.md"));
  const harness = emptyServices();
  const server = new RemoteWebSocketServer({
    token: "test-secret-token-value-32chars!!", services: harness.services, fileRoots: [root], webRoot: WEB_ROOT,
  });
  t.after(async () => {
    await server.close();
    await harness.turns.dispose();
    harness.services.presence.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const address = await server.listen(0);
  const origin = `http://${address.host}:${address.port}`;
  const cookie = await loginCookie(origin);
  for (const file of ["文档 # ? %.md", "image.svg"]) {
    const url = `${origin}/raw?${new URLSearchParams({ path: path.join(root, file) })}`;
    const response = await fetch(url, { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy")!, /^sandbox;/);
    assert.equal(response.headers.get("content-type"), file.endsWith("md")
      ? "text/markdown; charset=utf-8" : "image/svg+xml");
    assert.ok((await response.text()).includes("<script>"));
    const head = await fetch(url, { method: "HEAD", headers: { cookie } });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(head.headers.get("content-length"), response.headers.get("content-length"));
  }
  for (const file of [
    path.join(temp, "outside.md"),
    path.join(root, "escape.md"),
    path.join(root, "config.json"),
    path.join(root, "missing.png"),
  ]) {
    const response = await fetch(`${origin}/raw?${new URLSearchParams({ path: file })}`, { headers: { cookie } });
    assert.equal(response.status, 404, file);
  }
  assert.equal((await fetch(`${origin}/raw?path=note.md`, { headers: { cookie } })).status, 404);
  assert.equal((await fetch(`${origin}/raw?path=a.md&path=b.md`, { headers: { cookie } })).status, 404);
  const imageUrl = `${origin}/raw?${new URLSearchParams({ path: path.join(root, "image.svg") })}`;
  assert.equal((await fetch(imageUrl, { method: "POST", headers: { cookie } })).status, 405);
  for (const asset of ["/view?path=note.md", "/viewer.js?v=1", "/viewer.css?v=1"]) {
    const response = await fetch(origin + asset);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy")!, /object-src 'none'/);
  }
});

async function writeWebRoot(t: test.TestContext, files: Record<string, string>): Promise<string> {
  const webRoot = await mkdtemp(path.join(tmpdir(), "grok-pwa-http-"));
  t.after(() => rm(webRoot, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(path.join(webRoot, name), body);
  }
  return webRoot;
}

async function startWeb(
  t: test.TestContext,
  webRoot: string,
): Promise<{ base: string; server: RemoteWebSocketServer }> {
  const harness = emptyServices();
  const server = new RemoteWebSocketServer({
    token: "test-secret-token-value-32chars!!",
    services: harness.services,
    webRoot,
  });
  t.after(async () => {
    await server.close();
    await harness.turns.dispose();
    harness.services.presence.dispose();
  });
  const address = await server.listen(0);
  return { server, base: `http://${address.host}:${address.port}` };
}

const WEB_FILES = {
  "index.html": '<head><script type="module" src="/app.js"></script><link href="/styles.css" rel="stylesheet"></head>mark-A',
  "view.html": '<head><script type="module" src="/viewer.js"></script><link href="/viewer.css" rel="stylesheet"></head>',
  "app.js": 'import "./markdown.js"; window.__PWA_MARK__ = "A";',
  "theme.js": "// theme",
  "strings.js": "// strings",
  "i18n.js": "// i18n",
  "confirm-dialog.js": "// confirm dialog",
  "markdown.js": "// dependency-A",
  "delivery-card.js": "// delivery cards",
  "styles.css": "body { color: red }",
  "viewer.js": 'import "./markdown.js";',
  "viewer.css": ".file-viewer {}",
  "boot.js": "// boot",
  "notice.js": "// notice",
  "selection-bar.js": "// selection bar",
  "display-timezone.js": "// display time zone",
  "slash-menu.js": "// menu",
  "manifest.webmanifest": "{}",
  "icon.svg": "<svg></svg>",
  "logo.svg": "<svg></svg>",
  "icon-192.png": "fake png",
  "icon-512.png": "fake png",
  "icon-512-maskable.png": "fake png",
  "sw.js": "// sw-A",
};

const scriptUrl = (html: string) => /src="([^"]+)"/u.exec(html)![1]!;

test("a running server keeps its startup frontend until restart; old module URLs survive the restart", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  const running = await startWeb(t, webRoot);
  const base = running.base;
  const first = await fetch(base);
  assert.match(first.headers.get("cache-control")!, /no-cache/u);
  const firstHtml = await first.text();
  assert.match(firstHtml, /mark-A/u);
  const oldApp = scriptUrl(firstHtml);
  assert.match(oldApp, /^\/assets\/[a-f0-9]{64}\/app.js$/u);
  assert.match(firstHtml, /<meta name="grok-remote-assets"/u);
  const oldModule = new URL("./markdown.js", `${base}${oldApp}`).pathname;
  const asset = await fetch(`${base}${oldApp}`);
  assert.match(asset.headers.get("cache-control")!, /immutable/u);
  assert.match(await asset.text(), /__PWA_MARK__ = "A"/u);
  assert.equal(await (await fetch(`${base}${oldModule}`)).text(), "// dependency-A");
  const view = await (await fetch(`${base}/view`)).text();
  assert.match(view, /\/assets\/[a-f0-9]{64}\/viewer\.js/u);

  // Equivalent to git pull in a live worktree: the old process keeps serving its complete startup snapshot.
  await writeFile(path.join(webRoot, "markdown.js"), "// dependency-B");
  await writeFile(path.join(webRoot, "index.html"), WEB_FILES["index.html"].replace("mark-A", "mark-B"));
  await writeFile(path.join(webRoot, "sw.js"), "// sw-B");
  assert.equal(await (await fetch(base)).text(), firstHtml);
  assert.equal(await (await fetch(`${base}${oldModule}`)).text(), "// dependency-A");
  assert.equal(await (await fetch(`${base}/sw.js`)).text(), "// sw-A");

  await running.server.close();
  const restarted = (await startWeb(t, webRoot)).base;
  const secondHtml = await (await fetch(restarted)).text();
  assert.match(secondHtml, /mark-B/u);
  const newApp = scriptUrl(secondHtml);
  assert.notEqual(newApp, oldApp);
  const newModule = new URL("./markdown.js", `${restarted}${newApp}`).pathname;
  assert.equal(await (await fetch(`${restarted}${newModule}`)).text(), "// dependency-B");
  assert.equal(await (await fetch(`${restarted}${oldModule}`)).text(), "// dependency-A");
  assert.equal(await (await fetch(`${restarted}/sw.js`)).text(), "// sw-B");

  const head = await fetch(`${restarted}${newApp}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await fetch(`${restarted}${newApp.replace("app.js", "config.json")}`)).status, 404);
  assert.equal((await fetch(`${restarted}/assets/${"0".repeat(64)}/app.js`)).status, 404);
  assert.equal((await fetch(`${restarted}/assets/${"0".repeat(64)}/%2e%2e%2findex.html`)).status, 404);
  assert.equal((await fetch(`${restarted}/boot.js`)).status, 200);
  assert.equal((await fetch(`${restarted}/icon.svg`)).status, 200);
});

test("repeated releases keep only the current and two previous snapshots on disk", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  const apps: string[] = [];
  for (let release = 0; release < 4; release += 1) {
    await writeFile(path.join(webRoot, "boot.js"), `// boot ${release}`);
    const { base, server } = await startWeb(t, webRoot);
    const app = scriptUrl(await (await fetch(base)).text());
    apps.push(app);
    await server.close();
    // Directory times determine publication order; space them apart without relying on filesystem timestamp precision.
    const at = new Date(Date.now() - (10 - release) * 60_000);
    await utimes(path.join(webRoot, ".web-assets", app.split("/")[2]!), at, at);
  }
  await writeFile(path.join(webRoot, "boot.js"), "// boot current");
  const { base } = await startWeb(t, webRoot);
  const current = scriptUrl(await (await fetch(base)).text());
  const kept = (await readdir(path.join(webRoot, ".web-assets"))).filter((name) => !name.startsWith("."));
  assert.deepEqual(kept.sort(), [current, apps[2]!, apps[3]!].map((url) => url.split("/")[2]!).sort());
  assert.equal((await fetch(`${base}${apps[0]}`)).status, 404);
  assert.equal((await fetch(`${base}${apps[1]}`)).status, 404);
  assert.equal((await fetch(`${base}${apps[2]}`)).status, 200);
  assert.equal((await fetch(`${base}${apps[3]}`)).status, 200);
});

test("storage failures for older versioned assets are not disguised as missing files", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  const previous = await startWeb(t, webRoot);
  const appUrl = scriptUrl(await (await fetch(previous.base)).text());
  await previous.server.close();
  await writeFile(path.join(webRoot, "boot.js"), "// boot next");
  const { base } = await startWeb(t, webRoot);
  const snapshotFile = path.join(webRoot, ".web-assets", appUrl.split("/")[2]!, "app.js");
  await chmod(snapshotFile, 0);
  t.after(() => chmod(snapshotFile, 0o644).catch(() => {}));
  const denied = await fetch(`${base}${appUrl}`);
  assert.equal(denied.status, 500);
});

test("an incomplete frontend fails startup instead of being served or published", async (t) => {
  const webRoot = await writeWebRoot(t, WEB_FILES);
  await rm(path.join(webRoot, "sw.js"));
  await assert.rejects(startWeb(t, webRoot), /Missing public asset: sw\.js/u);
  await assert.rejects(readdir(path.join(webRoot, ".web-assets")), { code: "ENOENT" });
});

function emptyServices(): { services: BrowserConnectionServices; turns: TurnRuntime } {
  const presence = new PresenceTracker();
  const disk = new GrokSessionDisk("/tmp");
  const store = new RemoteSessionStore("/tmp/grok-remote-test-state");
  const turns = new TurnRuntime({
    store,
    projects: { resolve: async () => ({ id: "p", name: "p", rootId: "r", path: "/tmp" }) },
    presence,
    grokBin: "grok",
    spawnAgent: () => {
      throw new Error("The test must not start Grok.");
    },
  });
  return {
    turns,
    services: {
    projects: {
      async list() {
        return [{ id: "projects/demo", name: "demo", rootId: "projects" }];
      },
    },
    sessions: {
      async list(): Promise<SessionPage> {
        return { sessions: [], marked: [], nextCursor: null };
      },
      async start(): Promise<OpenedSession> {
        throw new Error("Unused");
      },
      async open(): Promise<OpenedSession> {
        throw new Error("Unused");
      },
      async archive(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async unarchive(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async moveToTrash(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async restoreTrash(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async deleteTrash(_projectId: string, sessionIds: string[]) {
        return { succeeded: sessionIds, failed: [] };
      },
      async setMarked(projectId: string, sessionId: string, marked: boolean) {
        return {
          id: sessionId,
          title: "New session",
          preview: "",
          createdAt: 1,
          updatedAt: 1,
          state: "idle" as const,
          pending: false,
          projectId,
          projectName: "demo",
          marked,
          deletedAt: null,
          purgeAt: null,
        };
      },
      async ensureMeta() {
        throw new Error("Unused");
      },
    },
    turns,
    commands: new CommandRunner(turns, disk, store),
    locks: new ProjectTaskLocks(turns),
    presence,
    },
  };
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out.`)), 2_000);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function loginCookie(origin: string): Promise<string> {
  const response = await fetch(`${origin}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "test-secret-token-value-32chars!!" }),
  });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie")!.split(";")[0]!;
}
for (const wsCompression of [true, false]) {
  test(`WebSocket compression ${wsCompression} negotiates and transfers large payloads`, { timeout: 5000 }, async (t) => {
    const { services, turns } = emptyServices();
    t.after(async () => { await turns.dispose(); services.presence.dispose(); });
    const name = "project-" + "x".repeat(20_000);
    services.projects.list = async () => [{ id: "projects/demo", rootId: "projects", name }];
    const server = new RemoteWebSocketServer({ token: "test-secret-token-value-32chars!!", services, webRoot: WEB_ROOT, wsCompression });
    const address = await server.listen(0);
    t.after(() => server.close());
    const cookie = await loginCookie(`http://${address.host}:${address.port}`);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws`, { headers: { cookie } });
    t.after(() => socket.terminate());
    await once(socket, "open");
    assert.equal(socket.extensions.includes("permessage-deflate"), wsCompression);
    const result = await sendTestRequest(socket, { type: "projects.list", requestId: "list", padding: "x".repeat(5000) }) as { data: { projects: { name: string }[] } };
    assert.equal(result.data.projects[0]!.name, name);
  });
}

for (const reset of ["none", "invalid", "valid", "pong"] as const) {
  test(`heartbeat tolerates three unanswered probes and resets for ${reset}`, { timeout: 5000 }, async (t) => {
    const { services, turns } = emptyServices();
    t.after(async () => { await turns.dispose(); services.presence.dispose(); });
    const server = new RemoteWebSocketServer({ token: "test-secret-token-value-32chars!!", services,
      webRoot: WEB_ROOT, heartbeatIntervalMs: 60, heartbeatMaxMissed: 3 });
    const address = await server.listen(0);
    t.after(() => server.close());
    const cookie = await loginCookie(`http://${address.host}:${address.port}`);
    const socket = new WebSocket(`ws://${address.host}:${address.port}/ws`, { headers: { cookie }, autoPong: false });
    t.after(() => socket.terminate());
    let probes = 0;
    socket.on("ping", () => {
      probes++;
      if (reset === "invalid") socket.send('{"type":"unknown","requestId":"bad"}');
      if (probes === 3 && reset === "valid") socket.send('{"type":"connection.ping","requestId":"ok"}');
      if (probes === 3 && reset === "pong") socket.pong();
    });
    await once(socket, "open");
    await once(socket, "close");
    assert.equal(probes, reset === "valid" || reset === "pong" ? 6 : 3);
  });
}

async function sendTestRequest(socket: WebSocket, request: object): Promise<unknown> {
  const response = once(socket, "message");
  socket.send(JSON.stringify(request));
  return JSON.parse(String((await response)[0]));
}

test("delivery downloads require authentication and origin, validate routes, and stream GET/HEAD with safe headers", async (t) => {
  const { IncomingMessage } = await import("node:http");
  const { Socket } = await import("node:net");
  const { SharedUploadError } = await import("../shared-upload/types.ts");
  const id = "12345678-1234-1234-1234-123456789abc";
  const delivery = { status: "available" as const, path: "/example/report.pdf", name: '报告"\r\n.pdf',
    attachmentId: id, size: 5, expiresAtMs: Date.now() + 60_000,
    binding: { caller: "grok" as const, projectId: "projects/demo", sessionId: "session" } };
  const harness = emptyServices();
  let calls = 0;
  let length = "5";
  let upstreamError: Error | null = null;
  const server = new RemoteWebSocketServer({ token: "test-secret-token-value-32chars!!", services: harness.services, webRoot: WEB_ROOT,
    findDelivery: (key) => key === id ? delivery : null,
    uploads: { async upload() { throw new Error("unused"); }, async getContent(binding, key) {
      calls++;
      assert.deepEqual(binding, delivery.binding);
      assert.equal(key, id);
      if (upstreamError) throw upstreamError;
      const source = new IncomingMessage(new Socket());
      source.headers["content-length"] = length;
      source.push(Buffer.from("hello")); source.push(null);
      return source;
    } },
  });
  t.after(async () => { await server.close(); await harness.turns.dispose(); harness.services.presence.dispose(); });
  const address = await server.listen(0);
  const base = `http://${address.host}:${address.port}`;
  const url = `${base}/deliveries/${id}`;
  const cookie = await loginCookie(base);
  const unauthenticated = await fetch(url);
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(url, { headers: { cookie, origin: "https://evil.example" } })).status, 403);
  const wrongMethod = await fetch(url, { method: "POST", headers: { cookie } });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET, HEAD");
  for (const route of ["invalid", `${id}/extra`, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"]) {
    assert.equal((await fetch(`${base}/deliveries/${route}`, { headers: { cookie } })).status, 404);
  }
  assert.equal(calls, 0);
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(url, { method, headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/octet-stream");
    assert.equal(response.headers.get("content-length"), "5");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.ok(response.headers.get("set-cookie"));
    const disposition = response.headers.get("content-disposition")!;
    assert.match(disposition, /^attachment; filename="/u);
    assert.match(disposition, /filename\*=UTF-8''%E6%8A%A5%E5%91%8A/u);
    assert.equal(/[\r\n]/u.test(disposition), false);
    assert.equal(await response.text(), method === "HEAD" ? "" : "hello");
  }
  const called = calls;
  delivery.expiresAtMs = Date.now();
  assert.equal((await fetch(url, { headers: { cookie } })).status, 410);
  assert.equal(calls, called);
  delivery.expiresAtMs = Date.now() + 60_000;
  for (const [code, status, expected] of [["attachment_unavailable", 404, 410], ["not_found", 404, 503],
    ["unavailable", 503, 503], ["invalid_response", 500, 502]] as const) {
    upstreamError = new SharedUploadError(code, "upstream", status);
    assert.equal((await fetch(url, { headers: { cookie } })).status, expected);
  }
  upstreamError = new Error("network unavailable");
  assert.equal((await fetch(url, { headers: { cookie } })).status, 502);
  upstreamError = null;
  for (const invalid of ["6", "nonsense", ""]) {
    length = invalid;
    assert.equal((await fetch(url, { headers: { cookie } })).status, 502);
  }
});

test("delivery downloads return 503 without the upload service and abort pending upstream work on close", async (t) => {
  const id = "12345678-1234-1234-1234-123456789abc";
  const delivery = { status: "available" as const, path: "/example/report.pdf", name: "report.pdf", attachmentId: id,
    size: 5, expiresAtMs: Date.now() + 60_000,
    binding: { caller: "grok" as const, projectId: "projects/demo", sessionId: "session" } };
  for (const enabled of [false, true]) {
    const harness = emptyServices();
    let started!: () => void;
    let aborted = false;
    const pending = new Promise<void>((resolve) => { started = resolve; });
    const server = new RemoteWebSocketServer({ token: "test-secret-token-value-32chars!!", services: harness.services, webRoot: WEB_ROOT,
      findDelivery: () => delivery,
      ...(enabled ? { uploads: { async upload() { throw new Error("unused"); }, getContent(_binding, _id, signal) {
        started();
        return new Promise<import("node:http").IncomingMessage>((_resolve, reject) => {
          signal!.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); }, { once: true });
        });
      } } satisfies NonNullable<import("./http-server.ts").RemoteWebSocketServerOptions["uploads"]> } : {}),
    });
    t.after(async () => { await server.close(); await harness.turns.dispose(); harness.services.presence.dispose(); });
    const address = await server.listen(0);
    const base = `http://${address.host}:${address.port}`;
    const cookie = await loginCookie(base);
    const response = fetch(`${base}/deliveries/${id}`, { headers: { cookie } });
    if (enabled) {
      await withTimeout(pending, "starting upstream content request");
      await withTimeout(server.close(), "aborting download on shutdown");
      assert.equal(aborted, true);
      assert.equal((await response).status, 502);
    } else assert.equal((await response).status, 503);
  }
});
