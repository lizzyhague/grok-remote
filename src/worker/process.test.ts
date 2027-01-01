import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertWorkerCapacity,
  spawnGrokAgent,
  terminateAgent,
  WORKER_EXIT_WAIT_MS,
} from "./process.ts";

test("does not pass the web access token to a Grok worker", async (context) => {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "grok-remote-env-"));
  context.after(() => rm(temporaryDirectory, { recursive: true, force: true }));
  const capturePath = path.join(temporaryDirectory, "environment.json");
  const fakeGrok = path.join(temporaryDirectory, "fake-grok.mjs");
  await writeFile(fakeGrok, `#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
await writeFile(process.env.GROK_REMOTE_ENV_CAPTURE, JSON.stringify({
  remoteToken: process.env.GROK_REMOTE_TOKEN ?? null,
  inherited: process.env.GROK_REMOTE_ENV_PROBE ?? null
}));
setInterval(() => {}, 1_000);
`, "utf8");
  await chmod(fakeGrok, 0o700);

  const agent = spawnGrokAgent({
    grokBin: fakeGrok,
    cwd: temporaryDirectory,
    environment: {
      ...process.env,
      GROK_REMOTE_TOKEN: "web-access-token-must-not-be-inherited",
      GROK_REMOTE_ENV_PROBE: "still-inherited",
      GROK_REMOTE_ENV_CAPTURE: capturePath,
    },
  });
  try {
    const captured = await waitForFile(capturePath, 2_000);
    assert.deepEqual(JSON.parse(captured), {
      remoteToken: null,
      inherited: "still-inherited",
    });
  } finally {
    await terminateAgent(agent);
  }
});

test("rejects new workers at the process and memory gates", () => {
  assert.throws(
    () => assertWorkerCapacity({
      activeWorkers: 2,
      maxWorkers: 2,
      minFreeMemoryBytes: 1,
      memory: { availableBytes: 10, platform: "linux", source: "linux-meminfo" },
    }),
    /limit has been reached/u,
  );
  assert.throws(
    () => assertWorkerCapacity({
      activeWorkers: 0,
      maxWorkers: 2,
      minFreeMemoryBytes: 1_000,
      memory: { availableBytes: 10, platform: "darwin", source: "darwin-vm-stat" },
    }),
    /does not have enough available memory/u,
  );
  assert.doesNotThrow(() => assertWorkerCapacity({
    activeWorkers: 1,
    maxWorkers: 2,
    minFreeMemoryBytes: 10,
    memory: { availableBytes: 100, platform: "linux", source: "linux-meminfo" },
  }));
  assert.doesNotThrow(() => assertWorkerCapacity({
    activeWorkers: 0,
    maxWorkers: 2,
    minFreeMemoryBytes: 1_000,
    memory: {
      availableBytes: 0,
      platform: "darwin",
      source: "os-freemem",
      degradedReason: "vm_stat failed",
    },
  }));
});

test("reaps descendants that ignore SIGTERM after the main worker exits", async (context) => {
  const { agent, helperPid } = await spawnWorkerWithStubbornDescendant(context);

  const started = Date.now();
  await terminateAgent(agent);

  assert.equal(agent.process.exitCode, 0);
  assert.equal(processExists(helperPid), false);
  assert.equal(processGroupExists(agent.pid), false);
  assert.ok(Date.now() - started < WORKER_EXIT_WAIT_MS / 2);
});

test("reaps surviving descendants even when the main worker exited before termination", async (context) => {
  const { agent, helperPid } = await spawnWorkerWithStubbornDescendant(context);

  const mainExited = once(agent.process, "exit");
  agent.process.stdin.end();
  await mainExited;
  assert.equal(processExists(helperPid), true);

  const started = Date.now();
  await terminateAgent(agent);

  assert.equal(processExists(helperPid), false);
  assert.equal(processGroupExists(agent.pid), false);
  assert.ok(Date.now() - started < WORKER_EXIT_WAIT_MS / 2);
});

async function spawnWorkerWithStubbornDescendant(context: test.TestContext) {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "grok-remote-reap-"));
  context.after(() => rm(temporaryDirectory, { recursive: true, force: true }));
  const helperPidPath = path.join(temporaryDirectory, "helper.pid");
  const helperPidTmp = `${helperPidPath}.tmp`;
  const fakeGrok = path.join(temporaryDirectory, "fake-grok.mjs");
  const helperScript = `
const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(helperPidTmp)}, String(process.pid));
fs.renameSync(${JSON.stringify(helperPidTmp)}, ${JSON.stringify(helperPidPath)});
setInterval(() => {}, 1_000);
`;
  await writeFile(fakeGrok, `#!/usr/bin/env node
import { spawn } from "node:child_process";
process.on("SIGTERM", () => process.exit(0));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
spawn(process.execPath, ["-e", ${JSON.stringify(helperScript)}], { stdio: "ignore" });
setInterval(() => {}, 1_000);
`, "utf8");
  await chmod(fakeGrok, 0o700);

  const agent = spawnGrokAgent({
    grokBin: fakeGrok,
    cwd: temporaryDirectory,
  });
  let helperPid: number | null = null;
  context.after(() => {
    if (helperPid !== null) {
      try {
        process.kill(helperPid, "SIGKILL");
      } catch {
        // Already reaped.
      }
    }
    try {
      process.kill(-agent.pid, "SIGKILL");
    } catch {
      // Already reaped.
    }
  });

  helperPid = Number((await waitForFile(helperPidPath, 2_000)).trim());
  assert.ok(Number.isInteger(helperPid) && helperPid > 0);
  assert.equal(processExists(helperPid), true);
  return { agent, helperPid };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return await readFile(filePath, "utf8");
    } catch (error) {
      if (!isMissingFile(error) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
