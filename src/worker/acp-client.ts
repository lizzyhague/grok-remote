import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import {
  encodeMessage,
  isNotification,
  isRequest,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from "./jsonrpc.ts";

export type AcpPermissionRequest = {
  rpcId: number | string;
  sessionId: string;
  toolCall: Record<string, unknown>;
  options: Array<{ optionId: string; name: string; kind: string }>;
};

export type AcpUpdate = {
  sessionId: string;
  update: Record<string, unknown>;
  meta?: Record<string, unknown>;
};

export type AcpContextInfo = {
  used?: number;
  total?: number;
  systemPromptTokens?: number;
  toolDefinitionsCount?: number;
  toolDefinitionsTokens?: number;
  compactionCount?: number;
  turnCount?: number;
  toolCallCount?: number;
  messageCount?: number;
  messageTokens?: number;
  freeTokens?: number;
  usagePct?: number;
  autoCompactThresholdPercent?: number;
  usageCategories?: Array<{ label?: string; tokens?: number; detail?: string }>;
};

export type AcpSessionInfo = {
  sessionId: string;
  shellVersion?: string;
  cwd?: string;
  agentName?: string;
  model?: string;
  modelDisplayName?: string;
  resolvedModelId?: string | null;
  modelFingerprint?: string | null;
  apiBackend?: string;
  turns?: number;
  turnIndex?: number;
  context?: AcpContextInfo;
};

export type AcpRewindPoint = {
  prompt_index: number;
  created_at?: string;
  num_file_snapshots?: number;
  has_file_changes?: boolean;
  prompt_preview?: string;
};

export type AcpRewindResult = {
  success: boolean;
  target_prompt_index?: number;
  mode?: string;
  prompt_text?: string | null;
  error?: string | null;
};

export type AcpPromptContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | {
    type: "resource";
    resource:
      | { uri: string; mimeType?: string; text: string }
      | { uri: string; mimeType?: string; blob: string };
  };

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

/**
 * Appended to the system prompt for new Grok sessions. Sent only with session/new;
 * session/resume omits it so on-demand worker restarts do not append it again.
 */
export const GROK_REMOTE_SESSION_RULES = [
  "Grok Remote is a remote-use platform made of a browser PWA and a local backend. It connects Grok to a web page through Grok ACP, so the user can use Grok from a phone or a computer. You are talking with the user through Grok Remote. The user sends messages from the web page and sees the Grok Remote browser interface, not the Grok TUI terminal interface.",
  "The backend service `grok-remote` hosts this conversation and is part of the current session's runtime. Modifying, restarting or stopping the service's process, configuration or network connection may interrupt the current session. Before any operation that touches Grok Remote itself, explain the impact first. Do the operations and checks you can do yourself; use a delayed restart when needed. If the user must restart the service outside the current session, give only the minimal command needed.",
  "File previews (/view): /view previews only Markdown documents and images. /view and /deliver share the allowed directories: configured project directories and ~/preview. Permanent files go in their proper locations inside the current project. Temporary previews used only for comparison, selection or experimentation always go in ~/preview, whatever the project, and are not added to Git; the user deletes them after viewing. Do not put these files in ~/.grok or /tmp. Provide a Markdown link whose target is /view?path= followed by the URL-encoded absolute path, for example [Preview report](/view?path=%2Fexample%2Fproject%2Freport.md).",
  "Delivering files (/deliver): To give the user a downloadable file, provide a Markdown link whose target is /deliver?path= followed by the URL-encoded absolute path, for example [Download report](/deliver?path=%2Fexample%2Fproject%2Freport.pdf). Do not put the link in inline code or a fenced code block. Only individual regular files within the shared allowed directories can be delivered, up to 25 MiB each; directories cannot be delivered. Delivery and /view previews are independent; you can provide both links for the same file. Grok Remote prepares a copy after the entire turn ends and renders a download card. Do not invent /deliveries/<id> links. Delivery results arrive with the next input in an [AI_REMOTE_DELIVERY_RESULTS_V1] platform block; this is not user speech. If delivery fails, address the reported reason before delivering again.",
].join("\n\n");

/**
 * ACP JSON-RPC client. Does not advertise fs or terminal capabilities to Grok.
 *
 * Avoid node:readline because it treats U+2028 and U+2029 as line breaks, though both are valid in JSON strings.
 */
export class AcpClient extends EventEmitter {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;
  #closed = false;
  #buffer = "";
  #initialize: unknown = null;

  constructor(proc: ChildProcessWithoutNullStreams) {
    super();
    this.#proc = proc;
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => this.#onStdout(chunk));
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.emit("stderr", text);
    });
    proc.on("exit", (code, signal) => {
      this.#closed = true;
      this.#failAll(new Error(`The Grok worker exited (${signal ?? code ?? "unknown"}).`));
      this.emit("exit", { code, signal });
    });
  }

  get initializeResult(): unknown {
    return this.#initialize;
  }

  async initialize(): Promise<unknown> {
    this.#initialize = await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: {
        name: "grok_remote",
        title: "Grok Remote",
        version: "0.1.0",
      },
      clientCapabilities: {},
    });
    return this.#initialize;
  }

  async sessionNew(cwd: string, yoloMode: boolean): Promise<string> {
    const result = await this.request("session/new", {
      cwd,
      mcpServers: [],
      _meta: { yoloMode, rules: GROK_REMOTE_SESSION_RULES },
    }) as { sessionId?: string };
    if (!result?.sessionId) {
      throw new Error("Grok did not return a session ID.");
    }
    return result.sessionId;
  }

  async sessionResume(sessionId: string, cwd: string, yoloMode: boolean): Promise<void> {
    await this.request("session/resume", {
      sessionId,
      cwd,
      mcpServers: [],
      _meta: { yoloMode },
    });
  }

  async sessionSetModel(
    sessionId: string,
    modelId: string,
    reasoningEffort: string | null = null,
  ): Promise<void> {
    await this.request("session/set_model", {
      sessionId,
      modelId,
      ...(reasoningEffort ? { _meta: { reasoningEffort } } : {}),
    });
  }

  async sessionSetMode(sessionId: string, modeId: string): Promise<void> {
    await this.request("session/set_mode", { sessionId, modeId });
  }

  async sessionRename(sessionId: string, title: string): Promise<void> {
    const result = await this.request("_x.ai/session/rename", {
      sessionId,
      title,
      resetToAuto: false,
    }) as { success?: boolean };
    if (result?.success !== true) {
      throw new Error("Grok did not complete the session rename.");
    }
  }

  async sessionInfo(sessionId: string): Promise<AcpSessionInfo> {
    const response = await this.request("_x.ai/session/info", { sessionId }) as {
      result?: AcpSessionInfo;
    };
    if (!response?.result || typeof response.result.sessionId !== "string") {
      throw new Error("Grok did not return the session status.");
    }
    return response.result;
  }

  async sessionCompact(sessionId: string): Promise<void> {
    await this.request("_x.ai/compact_conversation", { sessionId });
  }

  async rewindPoints(sessionId: string): Promise<AcpRewindPoint[]> {
    const response = await this.request("_x.ai/rewind/points", { sessionId }) as {
      rewind_points?: unknown;
    };
    if (!Array.isArray(response?.rewind_points)) return [];
    return response.rewind_points.filter(isRewindPoint);
  }

  async rewindConversation(sessionId: string, targetPromptIndex: number): Promise<AcpRewindResult> {
    return await this.request("_x.ai/rewind/execute", {
      sessionId,
      targetPromptIndex,
      force: true,
      mode: "conversation_only",
    }) as AcpRewindResult;
  }

  async sessionPrompt(
    sessionId: string,
    input: string | AcpPromptContent[],
    onSent?: () => void,
  ): Promise<{ stopReason?: string }> {
    return await this.request("session/prompt", {
      sessionId,
      prompt: typeof input === "string" ? [{ type: "text", text: input }] : input,
    }, onSent) as { stopReason?: string };
  }

  sessionCancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  async sessionClose(sessionId: string): Promise<void> {
    try {
      await this.request("session/close", { sessionId });
    } catch {
      // Close capability varies by version; process-group cleanup is the fallback.
    }
  }

  respondPermission(
    rpcId: number | string,
    outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string },
  ): void {
    this.#write({
      jsonrpc: "2.0",
      id: rpcId,
      result: { outcome },
    });
  }

  request(method: string, params: unknown, onSent?: () => void): Promise<unknown> {
    if (this.#closed || this.#proc.stdin.destroyed || this.#proc.stdin.writableEnded) {
      return Promise.reject(new Error("The Grok worker is already closed."));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.#write({ jsonrpc: "2.0", id, method, params });
        onSent?.();
      } catch (error) {
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(new Error("The Grok worker is closed."));
    if (!this.#proc.killed) {
      this.#proc.stdin.end();
    }
  }

  #onStdout(chunk: string): void {
    if (this.#closed) return;
    this.#buffer += chunk;
    let index: number;
    while ((index = this.#buffer.indexOf("\n")) >= 0) {
      let line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.#onLine(line);
    }
  }

  #onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      this.emit("stderr", trimmed);
      return;
    }

    if (isRequest(message)) {
      this.#onServerRequest(message);
      return;
    }
    if (isNotification(message)) {
      if (message.method === "session/update" || message.method === "_x.ai/session/update") {
        const params = (message.params ?? {}) as Record<string, unknown>;
        this.emit("update", {
          sessionId: typeof params.sessionId === "string" ? params.sessionId : "",
          update: (params.update ?? {}) as Record<string, unknown>,
          meta: {
            ...metadata((message as unknown as Record<string, unknown>)._meta),
            ...metadata(params._meta),
            ...metadata(metadata(params.update)._meta),
          },
        } satisfies AcpUpdate);
      }
      this.emit("notification", message);
      return;
    }
    if (message.id === null || message.id === undefined) return;
    const pending = this.#pending.get(Number(message.id));
    if (!pending) return;
    this.#pending.delete(Number(message.id));
    if (message.error) {
      pending.reject(new Error(message.error.message));
      return;
    }
    pending.resolve(message.result);
  }

  #onServerRequest(message: JsonRpcRequest): void {
    if (message.method === "session/request_permission") {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const options = Array.isArray(params.options) ? params.options : [];
      this.emit("permission", {
        rpcId: message.id,
        sessionId: typeof params.sessionId === "string" ? params.sessionId : "",
        toolCall: (params.toolCall ?? {}) as Record<string, unknown>,
        options: options.filter(isPermissionOption),
      } satisfies AcpPermissionRequest);
      return;
    }
    this.#write({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    });
  }

  #write(message: JsonRpcMessage): void {
    if (this.#closed || this.#proc.stdin.destroyed) return;
    this.#proc.stdin.write(encodeMessage(message));
  }

  #failAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

function isPermissionOption(
  value: unknown,
): value is { optionId: string; name: string; kind: string } {
  return typeof value === "object" &&
    value !== null &&
    typeof (value as { optionId?: unknown }).optionId === "string" &&
    typeof (value as { kind?: unknown }).kind === "string";
}

function isRewindPoint(value: unknown): value is AcpRewindPoint {
  return typeof value === "object" &&
    value !== null &&
    Number.isInteger((value as AcpRewindPoint).prompt_index) &&
    (value as AcpRewindPoint).prompt_index >= 0;
}

function metadata(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
