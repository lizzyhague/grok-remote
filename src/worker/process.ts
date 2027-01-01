import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { memoryLowMessage, type MemoryReading } from "../platform/system-resources.ts";

export const DEFAULT_MAX_WORKERS = 4;
export const DEFAULT_MIN_FREE_MEMORY_BYTES = 512 * 1_048_576;
export const WORKER_EXIT_WAIT_MS = 8_000;
const DESCENDANT_EXIT_WAIT_MS = 500;
const KILL_EXIT_WAIT_MS = 2_000;
const EXIT_POLL_INTERVAL_MS = 20;

export type SpawnedAgent = {
  pid: number;
  process: ChildProcessWithoutNullStreams;
  killGroup: (signal: NodeJS.Signals) => void;
  isGroupAlive?: () => boolean;
};

export type SpawnAgent = (options: {
  grokBin: string;
  cwd: string;
  environment?: NodeJS.ProcessEnv;
}) => SpawnedAgent;

export const spawnGrokAgent: SpawnAgent = (options) => {
  const child = spawn(options.grokBin, ["agent", "--no-leader", "stdio"], {
    cwd: options.cwd,
    env: withoutRemoteAccessToken(options.environment ?? process.env),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;

  if (child.pid === undefined || child.pid <= 0) {
    throw new Error("Could not start the Grok worker.");
  }

  const pid = child.pid;
  return {
    pid,
    process: child,
    killGroup: (signal) => {
      try {
        process.kill(-pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          try {
            child.kill(signal);
          } catch {
            // The process has already exited.
          }
        }
      }
    },
    isGroupAlive: () => processGroupAlive(pid),
  };
};

function withoutRemoteAccessToken(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnvironment = { ...environment };
  delete childEnvironment.GROK_REMOTE_TOKEN;
  return childEnvironment;
}

export function assertWorkerCapacity(options: {
  activeWorkers: number;
  maxWorkers: number;
  minFreeMemoryBytes: number;
  memory: MemoryReading;
}): void {
  if (options.activeWorkers >= options.maxWorkers) {
    throw Object.assign(new Error("The active Grok session limit has been reached. Wait for one to end and try again."), {
      code: "worker_limit",
    });
  }
  if (!options.memory.degradedReason && options.memory.availableBytes < options.minFreeMemoryBytes) {
    throw Object.assign(new Error(memoryLowMessage(options.memory, options.minFreeMemoryBytes)), {
      code: "memory_limit",
    });
  }
}

export async function terminateAgent(
  agent: SpawnedAgent,
  waitMs = WORKER_EXIT_WAIT_MS,
): Promise<void> {
  if (hasProcessExited(agent.process) && !isGroupAlive(agent)) {
    return;
  }

  agent.killGroup("SIGTERM");
  if (await waitForGroupExit(agent, waitMs, DESCENDANT_EXIT_WAIT_MS)) {
    return;
  }

  agent.killGroup("SIGKILL");
  await waitForGroupExit(agent, KILL_EXIT_WAIT_MS, KILL_EXIT_WAIT_MS);
}

function hasProcessExited(child: ChildProcessWithoutNullStreams): boolean {
  return typeof child.exitCode === "number" || typeof child.signalCode === "string";
}

function isGroupAlive(agent: SpawnedAgent): boolean {
  return agent.isGroupAlive ? agent.isGroupAlive() : false;
}

function processGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForGroupExit(
  agent: SpawnedAgent,
  graceMs: number,
  descendantGraceMs: number,
): Promise<boolean> {
  let deadline = Date.now() + graceMs;
  let mainExitedAt: number | null = null;
  for (;;) {
    const mainExited = hasProcessExited(agent.process);
    if (mainExited && !isGroupAlive(agent)) return true;
    if (mainExited && mainExitedAt === null) {
      mainExitedAt = Date.now();
      deadline = Math.min(deadline, mainExitedAt + descendantGraceMs);
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_INTERVAL_MS));
  }
}
