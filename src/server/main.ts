import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { DeliveryStore } from "../deliveries/store.ts";

import { CommandRunner } from "../commands/runner.ts";
import { ProjectCatalog } from "../projects/catalog.ts";
import { GrokSessionDisk, resolveGrokHome } from "../sessions/disk.ts";
import {
  resolveLayoutStatePath,
  SessionLayoutStore,
} from "../sessions/layout-store.ts";
import { SessionService } from "../sessions/service.ts";
import { AttachmentDisplayIndex } from "../sessions/attachment-index.ts";
import { RemoteSessionStore, resolveStateDir } from "../sessions/store.ts";
import { SharedUploadClient } from "../shared-upload/client.ts";
import { resolveSharedUploadSocket } from "../shared-upload/paths.ts";
import { PresenceTracker } from "./presence.ts";
import { ProjectTaskLocks } from "./project-locks.ts";
import { RemoteWebSocketServer } from "./http-server.ts";
import { normalizeFrameAncestors } from "./frame-ancestors.ts";
import { buildViewableRoots, ensurePreviewRoot } from "./viewable-roots.ts";
import { TurnRuntime } from "../turns/runtime.ts";
import {
  DEFAULT_MAX_WORKERS,
  DEFAULT_MIN_FREE_MEMORY_BYTES,
} from "../worker/process.ts";

const TRASH_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export async function main(): Promise<void> {
  const wsCompression = readWsCompression(process.env.GROK_REMOTE_WS_COMPRESSION);
  const frameAncestors = readFrameAncestors(process.env.GROK_REMOTE_FRAME_ANCESTORS);
  const token = process.env.GROK_REMOTE_TOKEN;
  if (!token || token.length < 32) {
    throw new Error("Set GROK_REMOTE_TOKEN to at least 32 characters.");
  }
  const port = readPort(process.env.GROK_REMOTE_PORT ?? "3000");
  const configPath = process.env.GROK_REMOTE_PROJECTS_CONFIG ??
    path.resolve("config/projects.json");
  const grokBin = process.env.GROK_BIN?.trim() || "grok";
  if (!await checkGrokBin(grokBin)) return;

  const projects = await ProjectCatalog.fromConfigFile(configPath);
  const previewRoot = await ensurePreviewRoot();
  const disk = new GrokSessionDisk(resolveGrokHome());
  const stateDir = resolveStateDir();
  const store = new RemoteSessionStore(stateDir);
  const attachmentIndex = await AttachmentDisplayIndex.open(stateDir);
  const deliveryStore = await DeliveryStore.open(stateDir);
  const viewableRoots = buildViewableRoots(projects.fileRoots(), [previewRoot]);
  const layout = await SessionLayoutStore.open(resolveLayoutStatePath());
  const presence = new PresenceTracker();
  const uploads = new SharedUploadClient(resolveSharedUploadSocket());
  const turns = new TurnRuntime({
    store,
    projects,
    presence,
    grokBin,
    deliveryRoots: viewableRoots,
    uploads,
    attachmentIndex,
    deliveryStore,
    maxWorkers: readPositiveInt(process.env.GROK_REMOTE_MAX_WORKERS, DEFAULT_MAX_WORKERS),
    minFreeMemoryBytes: readPositiveInt(
      process.env.GROK_REMOTE_MIN_FREE_MEMORY_MB,
      DEFAULT_MIN_FREE_MEMORY_BYTES / 1_048_576,
    ) * 1_048_576,
  });
  const sessions = new SessionService(projects, disk, store, layout, {
    isRunning: (sessionId) => turns.isBusy(sessionId),
    attachmentIndex,
    deliveryStore,
  });
  await sessions.discardUnboundPending();
  await turns.markOrphanedTurnsInterrupted();
  const commands = new CommandRunner(turns, disk, store);
  let cleanupTimer: NodeJS.Timeout | null = null;
  const remote = new RemoteWebSocketServer({
    wsCompression,
    frameAncestors,
    token,
    fileRoots: viewableRoots,
    findDelivery: (id) => deliveryStore.findAvailable(id),
    allowedOrigins: readAllowedOrigins(process.env.GROK_REMOTE_ALLOWED_ORIGINS),
    services: {
      projects,
      sessions,
      turns,
      commands,
      locks: new ProjectTaskLocks(turns),
      presence,
      uploads,
    },
    uploads,
  });

  try {
    await cleanExpiredTrash(sessions);
    cleanupTimer = setInterval(() => {
      void cleanExpiredTrash(sessions);
    }, TRASH_CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();
    const address = await remote.listen(port);
    console.log(`Grok Remote is listening on http://${address.host}:${address.port}/`);
    await waitForShutdownSignal();
  } finally {
    if (cleanupTimer) clearInterval(cleanupTimer);
    await remote.close();
    await turns.dispose();
    presence.dispose();
  }
}

export function readFrameAncestors(source: string | undefined): string[] {
  if (!source?.trim()) return [];
  return normalizeFrameAncestors(source.split(",").map((entry) => entry.trim()));
}

async function cleanExpiredTrash(sessions: SessionService): Promise<void> {
  const result = await sessions.purgeExpired();
  if (result.deleted > 0) {
    console.log(`Trash cleanup permanently deleted ${result.deleted} expired sessions.`);
  }
  for (const failure of result.failed) {
    console.error(`Trash cleanup could not delete session ${failure.sessionId}: ${failure.message}`);
  }
}

/** Preserve command-name startup; only explicit CLI paths are checked before serving. */
export async function checkGrokBin(
  grokBin: string,
  options: { wait?: () => Promise<void>; warn?: (message: string) => void } = {},
): Promise<boolean> {
  if (!grokBin.includes("/") && !grokBin.includes("\\")) return true;
  const wait = options.wait ?? (() => delay(1_000));
  const warn = options.warn ?? console.warn;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (!(await stat(grokBin)).isFile()) throw new Error(`Not a regular file: ${grokBin}`);
      await access(grokBin, constants.X_OK);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(`Grok CLI check ${attempt}/3 failed (GROK_BIN=${JSON.stringify(grokBin)}): ${reason}`);
    }
    if (attempt < 3) await wait();
  }
  warn(`Grok CLI is unavailable (GROK_BIN=${JSON.stringify(grokBin)}); stopping with exit code 0 to avoid repeated restarts. Install it or correct GROK_BIN, then restart the service.`);
  return false;
}

function readAllowedOrigins(source: string | undefined): string[] {
  return (source ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function readPort(source: string): number {
  const port = Number(source);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("GROK_REMOTE_PORT must be an integer from 1 to 65535.");
  }
  return port;
}

function readPositiveInt(source: string | undefined, fallback: number): number {
  if (!source) return fallback;
  const value = Number(source);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid numeric value: ${source}`);
  }
  return value;
}

function waitForShutdownSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export function readWsCompression(source: string | undefined): boolean {
  if (source === undefined) return true;
  switch (source.trim().toLowerCase()) {
    case "1": case "true": case "on": return true;
    case "0": case "false": case "off": return false;
    default: throw new Error("GROK_REMOTE_WS_COMPRESSION must be 1/true/on or 0/false/off.");
  }
}
