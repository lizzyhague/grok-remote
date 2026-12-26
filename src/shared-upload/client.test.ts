import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SharedUploadClient } from "./client.ts";
import { SharedUploadError } from "./types.ts";
import { prepareDeliveries } from "../deliveries/prepare.ts";

const binding = { caller: "grok", projectId: "example", sessionId: "session" } as const;
async function fixture(t: test.TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const root = await mkdtemp(path.join(tmpdir(), "grok-client-"));
  const socket = path.join(root, "api.sock");
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, client: new SharedUploadClient(socket) };
}
function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body));
}
function attachment(size: number) {
  return { ...binding, id: "copy", originalName: "report", size, declaredMime: "application/octet-stream",
    detectedMime: "application/octet-stream", kind: "file", sha256: "hash", createdAtMs: 1, expiresAtMs: 100 };
}

test("streams binary and empty input and retrieves content as a streaming response", async (t) => {
  const bytes = Buffer.alloc(200_000, 42);
  const { client } = await fixture(t, (request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      if (request.url === "/v1/uploads") {
        assert.equal(request.headers["x-upload-ticket"], "ticket");
        const length = Number(request.headers["content-length"]);
        assert.deepEqual(Buffer.concat(chunks), length ? bytes : Buffer.alloc(0));
        json(response, 201, { attachment: attachment(length) });
      } else {
        assert.equal(request.url, "/v1/attachments/copy/content");
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), binding);
        response.writeHead(200, { "content-length": bytes.length }); response.end(bytes);
      }
    })().catch((error: unknown) => response.destroy(error as Error));
  });
  const result = await client.uploadStream("ticket", bytes.length, (async function* () {
    yield bytes.subarray(0, 100000); yield bytes.subarray(100000);
  })());
  assert.equal(result.size, bytes.length);
  const empty = await client.uploadStream("ticket", 0, (async function* () {})());
  assert.equal(empty.size, 0);
  const response = await client.getContent(binding, "copy");
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), bytes);
});

test("preserves a source error instead of reporting service unavailability", async (t) => {
  const { client } = await fixture(t, (request) => { request.resume(); request.on("error", () => {}); });
  const original = new Error("file changed");
  await assert.rejects(client.uploadStream("ticket", 2048, (async function* () {
    yield Buffer.alloc(1024); throw original;
  })()), (error: unknown) => error === original);
});

test("cancelling an upload closes the request and finalizes its source", async (t) => {
  const controller = new AbortController();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const { client } = await fixture(t, (request) => {
    request.once("data", () => controller.abort()); request.once("close", resolveClosed); request.on("error", () => {});
  });
  let finalized = false;
  await assert.rejects(client.uploadStream("ticket", 2048, (async function* () {
    try {
      yield Buffer.alloc(1024);
      await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      controller.signal.throwIfAborted(); yield Buffer.alloc(1024);
    } finally { finalized = true; }
  })(), controller.signal));
  await closed;
  assert.equal(finalized, true);
});

test("pre-aborted uploads do not consume their source; malformed upload acknowledgements fail", async (t) => {
  const { client } = await fixture(t, (request, response) => {
    request.resume(); request.on("end", () => json(response, 201, {}));
  });
  const controller = new AbortController(); controller.abort();
  let consumed = false;
  await assert.rejects(client.uploadStream("ticket", 1, (async function* () { consumed = true; yield Buffer.from("a"); })(), controller.signal));
  assert.equal(consumed, false);
  await assert.rejects(client.uploadStream("ticket", 0, (async function* () {})()),
    (error: unknown) => error instanceof SharedUploadError && error.code === "invalid_response");
});

test("content responses accept 2xx streams and decode non-2xx service errors", async (t) => {
  let status = 404;
  const { client } = await fixture(t, (request, response) => {
    request.resume(); request.on("end", () => status < 300 ? response.writeHead(status).end()
      : json(response, status, { error: { code: "attachment_unavailable", message: "Unavailable" } }));
  });
  for (const code of [404, 503]) {
    status = code;
    await assert.rejects(client.getContent(binding, "missing"), (error: unknown) => {
      assert.ok(error instanceof SharedUploadError);
      assert.equal(error.code, "attachment_unavailable"); assert.equal(error.status, code); return true;
    });
  }
  status = 204;
  const stream = await client.getContent(binding, "empty");
  assert.equal(stream.statusCode, 204); stream.resume();
});

test("ticket creation and content requests can be cancelled while awaiting headers", async (t) => {
  for (const method of ["ticket", "content"]) {
    const controller = new AbortController();
    const { client } = await fixture(t, (request) => { request.resume(); controller.abort(new Error("cancelled")); });
    const pending = method === "ticket" ? client.createTicket({ ...binding, originalName: "file", declaredMime: "text/plain", expectedSize: 1 }, controller.signal)
      : client.getContent(binding, "copy", controller.signal);
    await assert.rejects(pending, /cancelled/u);
  }
});

test("a real checked file uses the same ticket, binding and stream protocol", async (t) => {
  const bytes = Buffer.from([0, 255, 42, 128]);
  const { root, client } = await fixture(t, (request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      if (request.url === "/v1/tickets") {
        const input = JSON.parse(Buffer.concat(chunks).toString());
        assert.deepEqual(input, { ...binding, originalName: "report", declaredMime: "application/octet-stream", expectedSize: bytes.length });
        json(response, 201, { ticket: "ticket", expiresAtMs: 100, attachment: input });
      } else {
        assert.deepEqual(Buffer.concat(chunks), bytes); json(response, 201, { attachment: attachment(bytes.length) });
      }
    })().catch((error: unknown) => response.destroy(error as Error));
  });
  const file = path.join(root, "report"); await writeFile(file, bytes);
  const results = await prepareDeliveries({ source: `[file](/deliver?path=${encodeURIComponent(file)})`, roots: [root],
    binding, client, signal: new AbortController().signal });
  assert.equal(results[0]?.status, "available");
});
