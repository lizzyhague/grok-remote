import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readFrameAncestors, readWsCompression } from "./main.ts";
test("compression defaults on and validates boolean settings", () => {
  assert.equal(readWsCompression(undefined), true);
  for (const value of ["1", "true", "on", " TRUE "]) assert.equal(readWsCompression(value), true);
  for (const value of ["0", "false", "off", " OFF "]) assert.equal(readWsCompression(value), false);
  for (const value of ["", "yes", "2"]) assert.throws(() => readWsCompression(value), /GROK_REMOTE_WS_COMPRESSION/u);
});

test("invalid frame ancestors fail before checking GROK_BIN or creating state", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "grok-frame-startup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "state");
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GROK_REMOTE_TOKEN: "test-secret-token-at-least-32-characters",
      GROK_REMOTE_FRAME_ANCESTORS: "https://*.example.com",
      GROK_BIN: path.join(root, "missing-grok"),
      GROK_REMOTE_STATE_DIR: state,
      GROK_HOME: path.join(root, "grok-home"),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /GROK_REMOTE_FRAME_ANCESTORS/u);
  assert.doesNotMatch(result.stderr, /GROK_BIN was not found/u);
  assert.doesNotMatch(result.stdout, /is listening/u);
  await assert.rejects(lstat(state), { code: "ENOENT" });
});

test("frame ancestors default to none and normalize a comma-separated origin list", () => {
  for (const source of [undefined, "", "   "]) assert.deepEqual(readFrameAncestors(source), []);
  assert.deepEqual(readFrameAncestors("https://shell.example.com:9443"), ["https://shell.example.com:9443"]);
  assert.deepEqual(readFrameAncestors("https://SHELL.example.com:443, http://localhost:8080,https://shell.example.com"), [
    "https://shell.example.com", "http://localhost:8080",
  ]);
  assert.deepEqual(readFrameAncestors("https://[::1]:9443"), ["https://[::1]:9443"]);
});

test("frame ancestors reject broad sources, non-origins and policy injection", () => {
  for (const source of [
    "*", "https://*.example.com", "https://%2a.example.com", "'self'", "'none'", "https:",
    "ftp://example.com", "//example.com", "null", "data:text/html,hello", "https://",
    "https://shell.example.com/", "https://shell.example.com/path", "https://shell.example.com?x=1",
    "https://shell.example.com#part", "https://user:pass@shell.example.com", "https://@shell.example.com",
    "https://shell.example.com;script-src https://evil.example.com", "https://shell.example.com;",
    "https://shell.example.com https://other.example.com", "https://shell.exa\nmple.com",
    "https://shell.example.com\u0000", "https://shell.example.com\u001b",
    "https://shell.example.com\\path", "https://shell.example.com:99999",
    "https://shell.example.com,", ",https://shell.example.com", "https://shell.example.com,,https://other.example.com",
  ]) assert.throws(() => readFrameAncestors(source), /GROK_REMOTE_FRAME_ANCESTORS/u, source);
});
