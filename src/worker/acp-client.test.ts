import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { AcpClient, GROK_REMOTE_SESSION_RULES } from "./acp-client.ts";

const EXPECTED_GROK_REMOTE_SESSION_RULES = [
  "Grok Remote is a remote-use platform made of a browser PWA and a local backend. It connects Grok to a web page through Grok ACP, so the user can use Grok from a phone or a computer. You are talking with the user through Grok Remote. The user sends messages from the web page and sees the Grok Remote browser interface, not the Grok TUI terminal interface.",
  "The backend service `grok-remote` hosts this conversation and is part of the current session's runtime. Modifying, restarting or stopping the service's process, configuration or network connection may interrupt the current session. Before any operation that touches Grok Remote itself, explain the impact first. Do the operations and checks you can do yourself; use a delayed restart when needed. If the user must restart the service outside the current session, give only the minimal command needed.",
  "File previews (/view): /view previews only Markdown documents and images. /view and /deliver share the allowed directories: configured project directories and ~/preview. Permanent files go in their proper locations inside the current project. Temporary previews used only for comparison, selection or experimentation always go in ~/preview, whatever the project, and are not added to Git; the user deletes them after viewing. Do not put these files in ~/.grok or /tmp. Provide a Markdown link whose target is /view?path= followed by the URL-encoded absolute path, for example [Preview report](/view?path=%2Fexample%2Fproject%2Freport.md).",
  "Delivering files (/deliver): To give the user a downloadable file, provide a Markdown link whose target is /deliver?path= followed by the URL-encoded absolute path, for example [Download report](/deliver?path=%2Fexample%2Fproject%2Freport.pdf). Do not put the link in inline code or a fenced code block. Only individual regular files within the shared allowed directories can be delivered, up to 25 MiB each; directories cannot be delivered. Delivery and /view previews are independent; you can provide both links for the same file. Grok Remote prepares a copy after the entire turn ends and renders a download card. Do not invent /deliveries/<id> links. Delivery results arrive with the next input in an [AI_REMOTE_DELIVERY_RESULTS_V1] platform block; this is not user speech. If delivery fails, address the reported reason before delivering again.",
].join("\n\n");

test("initializes without advertising fs or terminal capabilities", async () => {
  const { proc, stdin, stdout } = fakeProcess();
  const client = new AcpClient(proc);
  const handshake = client.initialize();
  const line = await readLine(stdin);
  const message = JSON.parse(line) as {
    method: string;
    params: { clientCapabilities: unknown };
  };
  assert.equal(message.method, "initialize");
  assert.deepEqual(message.params.clientCapabilities, {});

  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
  })}\n`);
  const result = await handshake as { protocolVersion: number };
  assert.equal(result.protocolVersion, 1);
  await client.close();
});

test("explicitly sends the selected permission mode for new and resumed sessions", async () => {
  const { proc, stdin, stdout } = fakeProcess();
  const client = new AcpClient(proc);

  const created = client.sessionNew("/project", false);
  const newRequest = JSON.parse(await readLine(stdin)) as {
    id: number;
    method: string;
    params: { _meta: { yoloMode: boolean; rules?: string } };
  };
  assert.equal(newRequest.method, "session/new");
  assert.deepEqual(newRequest.params._meta, {
    yoloMode: false,
    rules: GROK_REMOTE_SESSION_RULES,
  });
  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: newRequest.id,
    result: { sessionId: "s1" },
  })}\n`);
  assert.equal(await created, "s1");

  const resumed = client.sessionResume("s1", "/project", true);
  const resumeRequest = JSON.parse(await readLine(stdin)) as {
    id: number;
    method: string;
    params: { _meta: { yoloMode: boolean; rules?: string } };
  };
  assert.equal(resumeRequest.method, "session/resume");
  assert.deepEqual(resumeRequest.params._meta, { yoloMode: true });
  assert.equal("rules" in resumeRequest.params._meta, false);
  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: resumeRequest.id,
    result: {},
  })}\n`);
  await resumed;
  await client.close();
});

test("keeps the exact preview and delivery Grok Remote session rules", () => {
  assert.equal(GROK_REMOTE_SESSION_RULES, EXPECTED_GROK_REMOTE_SESSION_RULES);
});

test("sends structured image and embedded-resource prompt blocks unchanged", async () => {
  const { proc, stdin, stdout } = fakeProcess();
  const client = new AcpClient(proc);
  const prompt = [
    { type: "text" as const, text: "inspect" },
    { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" },
    {
      type: "resource" as const,
      resource: { uri: "file://attachment/note.txt", mimeType: "text/plain", text: "hello" },
    },
  ];
  const pending = client.sessionPrompt("s1", prompt);
  const request = JSON.parse(await readLine(stdin)) as {
    id: number;
    method: string;
    params: unknown;
  };
  assert.equal(request.method, "session/prompt");
  assert.deepEqual(request.params, { sessionId: "s1", prompt });
  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: request.id,
    result: { stopReason: "end_turn" },
  })}\n`);
  assert.equal((await pending).stopReason, "end_turn");
  await client.close();
});

test("forwards permission requests to the caller", async () => {
  const { proc, stdout } = fakeProcess();
  const client = new AcpClient(proc);
  const seen = new Promise((resolve) => {
    client.once("permission", resolve);
  });
  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    method: "session/request_permission",
    params: {
      sessionId: "s1",
      toolCall: { toolCallId: "c1", title: "run tests" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  })}\n`);
  const permission = await seen as { rpcId: number; options: unknown[] };
  assert.equal(permission.rpcId, 9);
  assert.equal(permission.options.length, 2);
  await client.close();
});

test("uses Grok ACP methods for session commands", async () => {
  const { proc, stdin, stdout } = fakeProcess();
  const client = new AcpClient(proc);

  await exchange(
    stdin,
    stdout,
    client.sessionSetModel("s1", "grok-4.5", "medium"),
    "session/set_model",
    {
      sessionId: "s1",
      modelId: "grok-4.5",
      _meta: { reasoningEffort: "medium" },
    },
    {},
  );
  await exchange(
    stdin,
    stdout,
    client.sessionSetMode("s1", "plan"),
    "session/set_mode",
    { sessionId: "s1", modeId: "plan" },
    {},
  );
  await exchange(
    stdin,
    stdout,
    client.sessionRename("s1", "new title"),
    "_x.ai/session/rename",
    { sessionId: "s1", title: "new title", resetToAuto: false },
    { success: true },
  );

  const infoPromise = client.sessionInfo("s1");
  const infoRequest = JSON.parse(await readLine(stdin)) as { id: number; method: string };
  assert.equal(infoRequest.method, "_x.ai/session/info");
  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: infoRequest.id,
    result: { result: { sessionId: "s1", model: "grok-4.5" } },
  })}\n`);
  assert.equal((await infoPromise).model, "grok-4.5");

  await exchange(
    stdin,
    stdout,
    client.sessionCompact("s1"),
    "_x.ai/compact_conversation",
    { sessionId: "s1" },
    {},
  );

  const pointsPromise = client.rewindPoints("s1");
  const pointsRequest = JSON.parse(await readLine(stdin)) as { id: number; method: string };
  assert.equal(pointsRequest.method, "_x.ai/rewind/points");
  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: pointsRequest.id,
    result: { rewind_points: [{ prompt_index: 3, prompt_preview: "latest" }] },
  })}\n`);
  assert.equal((await pointsPromise)[0]?.prompt_index, 3);

  const rewindPromise = client.rewindConversation("s1", 3);
  const rewindRequest = JSON.parse(await readLine(stdin)) as {
    id: number;
    method: string;
    params: unknown;
  };
  assert.equal(rewindRequest.method, "_x.ai/rewind/execute");
  assert.deepEqual(rewindRequest.params, {
    sessionId: "s1",
    targetPromptIndex: 3,
    force: true,
    mode: "conversation_only",
  });
  stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: rewindRequest.id,
    result: { success: true, prompt_text: "latest" },
  })}\n`);
  assert.equal((await rewindPromise).prompt_text, "latest");

  await client.close();
});

test("keeps U+2028 and U+2029 inside a JSON-RPC message", { timeout: 2_000 }, async () => {
  const { proc, stdout } = fakeProcess();
  const client = new AcpClient(proc);
  try {
    const result = client.request("test/echo", {});
    const response = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "a\u2028b\u2029c" } });
    // Write in two chunks to cover cross-chunk assembly and a trailing CR.
    stdout.write(response.slice(0, 10));
    stdout.write(`${response.slice(10)}\r\n`);
    assert.deepEqual(await result, { text: "a\u2028b\u2029c" });
  } finally {
    await client.close();
  }
});

function fakeProcess(): {
  proc: ChildProcessWithoutNullStreams;
  stdin: PassThrough;
  stdout: PassThrough;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = {
    stdin,
    stdout,
    stderr,
    killed: false,
    exitCode: null,
    pid: 1234,
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === "exit") stdin.on("end", () => listener(0, null));
      return proc;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      return proc.on(event, listener);
    },
    kill() {
      return true;
    },
  } as unknown as ChildProcessWithoutNullStreams;
  return { proc, stdin, stdout };
}

function readLine(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      stream.off("data", onData);
      resolve(chunk.toString("utf8").trim());
    };
    stream.on("data", onData);
  });
}

async function exchange(
  stdin: PassThrough,
  stdout: PassThrough,
  pending: Promise<unknown>,
  method: string,
  params: unknown,
  result: unknown,
): Promise<void> {
  const request = JSON.parse(await readLine(stdin)) as {
    id: number;
    method: string;
    params: unknown;
  };
  assert.equal(request.method, method);
  assert.deepEqual(request.params, params);
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
  await pending;
}


test("merges native prompt metadata from notification, params and update in precedence order", async () => {
  const { proc, stdout } = fakeProcess();
  const client = new AcpClient(proc);
  const received: unknown[] = [];
  client.on("update", (update) => received.push(update));
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", _meta: { promptId: "outer", outer: true },
    params: { sessionId: "session", _meta: { promptId: "params", promptIndex: 2 },
      update: { sessionUpdate: "agent_message_chunk", _meta: { promptId: "inner" } } } })}\n`);
  assert.deepEqual(received, [{ sessionId: "session", update: { sessionUpdate: "agent_message_chunk", _meta: { promptId: "inner" } },
    meta: { promptId: "inner", promptIndex: 2, outer: true } }]);
  await client.close();
});

test("does not report a prompt as sent when the worker is closed", async () => {
  const { proc } = fakeProcess();
  const client = new AcpClient(proc);
  await client.close();
  let sent = false;
  await assert.rejects(client.sessionPrompt("session", "hello", () => { sent = true; }), /already closed/u);
  assert.equal(sent, false);
});
