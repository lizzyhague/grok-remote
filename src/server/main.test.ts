import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, lstat, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkGrokBin, readFrameAncestors, readWsCompression } from "./main.ts";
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
  assert.doesNotMatch(result.stderr, /Grok CLI check/u);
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


test("unavailable explicit CLI paths retry three times and log the path, cause and successful exit", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "grok-cli-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nonExecutable = path.join(root, "not-executable");
  await writeFile(nonExecutable, "data", { mode: 0o600 });
  for (const [binary, reason] of [
    [path.join(root, "missing"), /ENOENT/u],
    [nonExecutable, /EACCES/u],
    [root, /Not a regular file/u],
  ] as const) {
    const warnings: string[] = [];
    let waits = 0;
    assert.equal(await checkGrokBin(binary, {
      wait: async () => { waits++; }, warn: (message) => warnings.push(message),
    }), false);
    assert.equal(waits, 2);
    assert.equal(warnings.length, 4);
    for (let index = 0; index < 3; index++) {
      assert.ok(warnings[index]!.includes(`${index + 1}/3`));
      assert.ok(warnings[index]!.includes(binary));
      assert.match(warnings[index]!, reason);
    }
    assert.match(warnings[3]!, /exit code 0.*repeated restarts/u);
  }
});

test("bare command names are not checked at startup", async () => {
  for (const binary of ["grok", "grok-not-installed"]) {
    assert.equal(await checkGrokBin(binary, {
      wait: async () => { assert.fail("Command names must not be retried"); },
      warn: () => { assert.fail("Command names must not be checked"); },
    }), true);
  }
});

test("an explicit CLI path restored during retries is accepted", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "grok-cli-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = path.join(root, "grok");
  let waits = 0;
  assert.equal(await checkGrokBin(binary, {
    wait: async () => { waits++; await writeFile(binary, "#!/bin/sh\n", { mode: 0o700 }); },
    warn: () => {},
  }), true);
  assert.equal(waits, 1);
});

for (const kind of ["missing", "non-executable", "directory"] as const) {
  test(`an unavailable Grok path (${kind}) exits 0 before creating state or listening`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "grok-cli-startup-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const state = path.join(root, "state");
    const binary = kind === "directory" ? root : path.join(root, "unavailable-grok");
    if (kind === "non-executable") await writeFile(binary, "data", { mode: 0o600 });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
      cwd: root, encoding: "utf8", timeout: 10_000,
      env: {
        PATH: process.env.PATH, HOME: root,
        GROK_REMOTE_TOKEN: "test-secret-token-at-least-32-characters",
        GROK_BIN: binary, GROK_REMOTE_STATE_DIR: state,
        GROK_HOME: path.join(root, "grok-home"),
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    assert.equal((result.stderr.match(/Grok CLI check/gu) ?? []).length, 3);
    assert.ok(result.stderr.includes(binary));
    const reason = kind === "missing" ? /ENOENT/u : kind === "directory" ? /Not a regular file/u : /EACCES/u;
    assert.match(result.stderr, reason);
    assert.match(result.stderr, /exit code 0.*repeated restarts/u);
    assert.doesNotMatch(result.stdout, /is listening/u);
    await assert.rejects(lstat(state), { code: "ENOENT" });
  });
}

for (const binary of [undefined, "grok"]) {
  test(`a bare Grok command (${binary ?? "default"}) continues startup even when PATH is empty`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "grok-cli-command-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // Reaching project-config loading proves that CLI lookup did not stop startup.
    const missingConfig = path.join(root, "missing-projects.json");
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
      cwd: root, encoding: "utf8", timeout: 10_000,
      env: {
        PATH: "", HOME: root, GROK_REMOTE_TOKEN: "t".repeat(40),
        GROK_REMOTE_PROJECTS_CONFIG: missingConfig,
        ...(binary ? { GROK_BIN: binary } : {}),
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(missingConfig));
    assert.doesNotMatch(result.stderr, /Grok CLI check|exit code 0/u);
  });
}
