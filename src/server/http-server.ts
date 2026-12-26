import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import type { DeliveryResult } from "../deliveries/prepare.ts";

import {
  WebSocket,
  WebSocketServer,
  type RawData,
} from "ws";

import { CookieAuth, secretsEqual } from "./auth.ts";
import { openViewableFile } from "./files.ts";
import { normalizeFrameAncestors } from "./frame-ancestors.ts";
import type { SharedUploadClient } from "../shared-upload/client.ts";
import { MAX_UPLOAD_BYTES, SharedUploadError } from "../shared-upload/types.ts";
import { localizeKnownText } from "../shared/local-text.ts";
import {
  BrowserConnection,
  type BrowserConnectionServices,
  type BrowserSocket,
} from "./connection.ts";
import { MAX_BROWSER_MESSAGE_BYTES } from "./protocol.ts";
import { WebAssets } from "./web-assets.ts";

export type RemoteServerAddress = {
  host: "127.0.0.1";
  port: number;
};

export type RemoteWebSocketServerOptions = {
  token: string;
  services: BrowserConnectionServices;
  fileRoots?: readonly string[];
  heartbeatIntervalMs?: number;
  heartbeatMaxMissed?: number;
  wsCompression?: boolean;
  allowedOrigins?: string[];
  frameAncestors?: readonly string[];
  webRoot?: string;
  uploads?: Pick<SharedUploadClient, "upload"> & Partial<Pick<SharedUploadClient, "getContent">>;
  findDelivery?: (id: string) => Extract<DeliveryResult, { status: "available" }> | null |
    Promise<Extract<DeliveryResult, { status: "available" }> | null>;
};

const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../public/", import.meta.url));
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_OUTBOUND_BUFFER_BYTES = 16 * 1_048_576;

const STATIC_FILES: Record<string, { file: string; contentType: string }> = {
  "/view": { file: "view.html", contentType: "text/html; charset=utf-8" },
  "/viewer.js": { file: "viewer.js", contentType: "text/javascript; charset=utf-8" },
  "/viewer.css": { file: "viewer.css", contentType: "text/css; charset=utf-8" },
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/boot.js": { file: "boot.js", contentType: "text/javascript; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/theme.js": { file: "theme.js", contentType: "text/javascript; charset=utf-8" },
  "/strings.js": { file: "strings.js", contentType: "text/javascript; charset=utf-8" },
  "/i18n.js": { file: "i18n.js", contentType: "text/javascript; charset=utf-8" },
  "/display-timezone.js": { file: "display-timezone.js", contentType: "text/javascript; charset=utf-8" },
  "/confirm-dialog.js": { file: "confirm-dialog.js", contentType: "text/javascript; charset=utf-8" },
  "/delivery-card.js": { file: "delivery-card.js", contentType: "text/javascript; charset=utf-8" },
  "/markdown.js": { file: "markdown.js", contentType: "text/javascript; charset=utf-8" },
  "/notice.js": { file: "notice.js", contentType: "text/javascript; charset=utf-8" },
  "/selection-bar.js": { file: "selection-bar.js", contentType: "text/javascript; charset=utf-8" },
  "/slash-menu.js": { file: "slash-menu.js", contentType: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
  "/manifest.webmanifest": {
    file: "manifest.webmanifest",
    contentType: "application/manifest+json; charset=utf-8",
  },
  "/icon.svg": { file: "icon.svg", contentType: "image/svg+xml; charset=utf-8" },
  "/logo.svg": { file: "logo.svg", contentType: "image/svg+xml; charset=utf-8" },
  "/icon-192.png": { file: "icon-192.png", contentType: "image/png" },
  "/icon-512.png": { file: "icon-512.png", contentType: "image/png" },
  "/icon-512-maskable.png": { file: "icon-512-maskable.png", contentType: "image/png" },
  "/sw.js": { file: "sw.js", contentType: "text/javascript; charset=utf-8" },
};

/** Browser entry point. It binds only to loopback; public-network and Tailscale configuration belong elsewhere. */
export class RemoteWebSocketServer {
  readonly #token: string;
  readonly #services: BrowserConnectionServices;
  readonly #auth: CookieAuth;
  readonly #fileRoots: readonly string[];
  readonly #heartbeatIntervalMs: number;
  readonly #heartbeatMaxMissed: number;
  readonly #allowedOrigins: ReadonlySet<string>;
  readonly #frameAncestors: string;
  readonly #webRoot: string;
  /** Loaded and fixed at listen(); later frontend worktree changes require a restart. */
  #webAssets: WebAssets | null = null;
  readonly #uploads: RemoteWebSocketServerOptions["uploads"];
  readonly #findDelivery: NonNullable<RemoteWebSocketServerOptions["findDelivery"]>;
  readonly #downloadsInFlight = new Set<AbortController>();
  readonly #http: Server;
  readonly #webSockets: WebSocketServer;
  readonly #connections = new Map<WebSocket, BrowserConnection>();
  #listening = false;

  constructor(options: RemoteWebSocketServerOptions) {
    if (!options.token) {
      throw new Error("WebSocket access token must not be empty.");
    }
    this.#token = options.token;
    this.#services = options.services;
    this.#auth = new CookieAuth(options.token);
    this.#fileRoots = options.fileRoots ?? [];
    this.#heartbeatMaxMissed = options.heartbeatMaxMissed ?? 3;
    if (!Number.isSafeInteger(this.#heartbeatMaxMissed) || this.#heartbeatMaxMissed < 1) {
      throw new Error("heartbeatMaxMissed must be a positive safe integer.");
    }
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.#allowedOrigins = new Set(options.allowedOrigins ?? []);
    const frameAncestors = normalizeFrameAncestors(options.frameAncestors ?? []);
    this.#frameAncestors = frameAncestors.length ? frameAncestors.join(" ") : "'none'";
    this.#webRoot = options.webRoot ?? DEFAULT_WEB_ROOT;
    this.#uploads = options.uploads;
    this.#findDelivery = options.findDelivery ?? (() => null);
    this.#http = createServer((request, response) => {
      void this.#serveHttp(request, response).catch(() => {
        if (response.headersSent) response.destroy();
        else sendJson(response, 500, { error: { message: "The request failed." } });
      });
    });
    this.#webSockets = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_BROWSER_MESSAGE_BYTES,
      perMessageDeflate: options.wsCompression === false ? false : {
        threshold: 1_024,
        zlibDeflateOptions: { level: 3 },
        zlibInflateOptions: { chunkSize: 10 * 1_024 },
        clientNoContextTakeover: true,
        serverNoContextTakeover: true,
        concurrencyLimit: 10,
      },
    });

    this.#http.on("upgrade", (request, socket, head) => {
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname !== "/ws") {
        socket.destroy();
        return;
      }
      if (!this.#originAllowed(request)) {
        console.warn(
          `Rejected a WebSocket upgrade with a mismatched origin: origin=${
            String(request.headers.origin)
          } host=${String(request.headers.host)}. ` +
            "If this is your own entry point, add it to GROK_REMOTE_ALLOWED_ORIGINS.",
        );
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!this.#auth.read(request.headers.cookie)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.#webSockets.handleUpgrade(request, socket, head, (webSocket) => {
        this.#webSockets.emit("connection", webSocket, request);
      });
    });
    this.#webSockets.on("connection", (webSocket) => {
      this.#accept(webSocket);
    });
  }

  async #serveHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && pathname === "/healthz") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end('{"status":"ok"}\n');
      return;
    }
    if (pathname === "/auth/login") {
      await this.#login(request, response);
      return;
    }
    if (pathname.startsWith("/deliveries/")) {
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("content-security-policy", "default-src 'none'; sandbox");
    }
    if (["/auth/session", "/raw", "/attachments/upload"].includes(pathname) || pathname.startsWith("/deliveries/")) {
      if (!this.#originAllowed(request)) {
        sendJson(response, 403, { error: { message: "The request origin does not match." } });
        return;
      }
      const cookie = this.#auth.read(request.headers.cookie);
      if (!cookie) {
        sendJson(response, 401, { error: { message: "Sign in first." } });
        return;
      }
      response.setHeader("set-cookie", this.#auth.header(cookie));
    }
    if (pathname === "/auth/session") {
      if (request.method !== "GET") {
        response.setHeader("allow", "GET");
        sendJson(response, 405, { error: { message: "Only GET is allowed." } });
      } else sendJson(response, 200, { authenticated: true });
      return;
    }
    if (pathname.startsWith("/deliveries/")) {
      await this.#serveDelivery(request, response, pathname);
      return;
    }
    if (pathname === "/raw") {
      await this.#serveRaw(request, response);
      return;
    }
    if (pathname === "/attachments/upload") {
      await this.#receiveUpload(request, response);
      return;
    }
    await this.#serveWebFile(request, response);
  }

  async #login(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendJson(response, 405, { error: { message: "Only POST is allowed." } });
      return;
    }
    if (!this.#originAllowed(request)) {
      sendJson(response, 403, { error: { message: "The login origin does not match." } });
      return;
    }
    if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      sendJson(response, 415, { error: { message: "A JSON request is required." } });
      return;
    }
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for await (const chunk of request) {
        const buffer = Buffer.from(chunk);
        length += buffer.length;
        if (length > 16_384) {
          sendJson(response, 413, { error: { message: "The login request is too large." } });
          return;
        }
        chunks.push(buffer);
      }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (typeof value !== "object" || value === null ||
          !("token" in value) || typeof value.token !== "string") {
        sendJson(response, 400, { error: { message: "Provide an access token." } });
        return;
      }
      if (!secretsEqual(value.token, this.#token)) {
        sendJson(response, 401, { error: { message: "The access token is incorrect." } });
        return;
      }
    } catch {
      sendJson(response, 400, { error: { message: "The login request is invalid." } });
      return;
    }
    response.setHeader("set-cookie", this.#auth.header(this.#auth.issue()));
    sendJson(response, 200, { authenticated: true });
  }

  async #serveRaw(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("content-security-policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("allow", "GET, HEAD");
      sendJson(response, 405, { error: { message: "Only GET or HEAD is allowed." } });
      return;
    }
    const params = new URL(request.url ?? "/", "http://127.0.0.1").searchParams;
    const file = params.getAll("path").length === 1
      ? await openViewableFile(this.#fileRoots, params.get("path")!) : null;
    if (!file) {
      sendJson(response, 404, { error: { message: "The file does not exist or is not allowed for viewing." } });
      return;
    }
    try {
      response.writeHead(200, {
        "content-type": file.contentType,
        "content-length": file.size,
      });
      if (request.method === "HEAD" || file.size === 0) response.end();
      else await pipeline(file.handle.createReadStream({ autoClose: false, end: file.size - 1 }), response);
    } finally {
      await file.handle.close();
    }
  }

  async #serveDelivery(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("allow", "GET, HEAD");
      sendJson(response, 405, { error: { message: "Only GET or HEAD is allowed." } });
      return;
    }
    const match = /^\/deliveries\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu.exec(pathname);
    const id = match?.[1];
    const delivery = id ? await this.#findDelivery(id) : null;
    if (!id || !delivery) {
      sendJson(response, 404, { error: { message: "The delivery does not exist." } });
      return;
    }
    if (delivery.expiresAtMs <= Date.now()) {
      sendJson(response, 410, { error: { message: "The delivery has expired." } });
      return;
    }
    if (!this.#uploads?.getContent || !this.#listening) {
      response.setHeader("connection", "close");
      sendJson(response, 503, { error: { message: "The attachment service is not available." } });
      return;
    }
    if (response.destroyed) return;
    const controller = new AbortController();
    const onClose = () => controller.abort();
    this.#downloadsInFlight.add(controller);
    response.once("close", onClose);
    let source: IncomingMessage | null = null;
    try {
      source = await this.#uploads.getContent(delivery.binding, id, controller.signal);
      const length = source.headers["content-length"];
      if (typeof length !== "string" || !/^\d+$/u.test(length) || Number(length) !== delivery.size) {
        sendJson(response, 502, { error: { message: "The attachment service returned invalid content." } });
        return;
      }
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": delivery.size,
        "content-disposition": downloadDisposition(delivery.name),
      });
      if (request.method === "HEAD" || delivery.size === 0) response.end();
      else await pipeline(source, response, { signal: controller.signal });
    } catch (error) {
      if (response.headersSent) response.destroy();
      else {
        if (!this.#listening) response.setHeader("connection", "close");
        const status = error instanceof SharedUploadError
          ? error.status === 404 && error.code === "attachment_unavailable" ? 410
            : error.status === 404 || error.status === 503 ? 503 : 502
          : 502;
        sendJson(response, status, { error: { message: status === 410 ? "The delivery has expired." : "The attachment service is not available." } });
      }
    } finally {
      source?.destroy();
      response.off("close", onClose);
      this.#downloadsInFlight.delete(controller);
    }
  }

  async #receiveUpload(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.method !== "POST") {
      response.writeHead(405, {
        "content-type": "application/json; charset=utf-8",
        allow: "POST",
      });
      response.end('{"error":{"code":"method_not_allowed","message":"Only POST uploads are allowed."}}\n');
      return;
    }
    if (!this.#originAllowed(request)) {
      response.writeHead(403, { "content-type": "application/json; charset=utf-8" });
      response.end('{"error":{"code":"origin_forbidden","message":"The upload origin does not match."}}\n');
      return;
    }
    if (!this.#uploads) {
      response.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      response.end('{"error":{"code":"uploads_unavailable","message":"The attachment service is not enabled."}}\n');
      return;
    }
    const ticket = request.headers["x-upload-ticket"];
    const contentLength = parseUploadLength(request.headers["content-length"]);
    if (typeof ticket !== "string" || !ticket) {
      sendUploadError(response, new SharedUploadError("missing_ticket", "The request is missing an upload ticket.", 401));
      return;
    }
    if (contentLength === null) {
      sendUploadError(response, new SharedUploadError(
        "invalid_content_length",
        "Uploads must provide a valid Content-Length.",
        411,
      ));
      return;
    }
    if (contentLength > MAX_UPLOAD_BYTES) {
      sendUploadError(response, new SharedUploadError(
        "file_too_large",
        "A single file must not exceed 25 MiB.",
        413,
      ));
      return;
    }
    try {
      const attachment = await this.#uploads.upload(ticket, contentLength, request);
      const body = Buffer.from(`${JSON.stringify({ attachment })}\n`);
      response.writeHead(201, {
        "content-type": "application/json; charset=utf-8",
        "content-length": body.byteLength,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(body);
    } catch (error) {
      sendUploadError(response, error);
    }
  }

  async #serveWebFile(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, {
        "content-type": "text/plain; charset=utf-8",
        "allow": "GET, HEAD",
      });
      response.end("Method not allowed\n");
      return;
    }

    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const webAssets = this.#webAssets!;
    let versioned: { body: Buffer; file: string } | null = null;
    if (pathname.startsWith("/assets/")) {
      versioned = await webAssets.read(pathname);
      if (!versioned) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("Not found\n");
        return;
      }
    }
    const asset = STATIC_FILES[versioned ? `/${versioned.file}` : pathname];
    if (!asset) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found\n");
      return;
    }

    const body = versioned?.body ?? webAssets.file(asset.file);
    if (!body) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found\n");
      return;
    }
    response.writeHead(200, {
      "content-type": asset.contentType,
      "content-length": body.byteLength,
      "cache-control": versioned
        ? "public, max-age=31536000, immutable"
        : pathname === "/sw.js"
          ? "no-cache"
          : "no-cache, must-revalidate",
      "content-security-policy": [
        "default-src 'self'",
        "connect-src 'self' ws: wss:",
        "img-src 'self' data:",
        "style-src 'self'",
        "script-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        `frame-ancestors ${this.#frameAncestors}`,
      ].join("; "),
      "x-content-type-options": "nosniff",
      ...(pathname === "/sw.js" ? { "service-worker-allowed": "/" } : {}),
    });
    response.end(request.method === "HEAD" ? undefined : body);
  }

  async listen(port: number): Promise<RemoteServerAddress> {
    if (this.#listening) {
      throw new Error("The WebSocket server is already running.");
    }
    // Read the frontend once before listening; an incomplete set fails startup instead of being served.
    this.#webAssets ??= await WebAssets.load(
      this.#webRoot,
      new Set(Object.values(STATIC_FILES).map((asset) => asset.file)),
      Object.values(STATIC_FILES)
        .map((asset) => asset.file)
        .filter((file) => /\.(js|css)$/u.test(file) && file !== "sw.js"),
    );
    return await new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.#http.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.#http.off("error", onError);
        this.#listening = true;
        const address = this.#http.address() as AddressInfo;
        resolve({ host: "127.0.0.1", port: address.port });
      };
      this.#http.once("error", onError);
      this.#http.once("listening", onListening);
      this.#http.listen(port, "127.0.0.1");
    });
  }

  async close(): Promise<void> {
    this.#services.locks.dispose();
    if (!this.#listening) {
      return;
    }
    this.#listening = false;
    for (const controller of this.#downloadsInFlight) controller.abort();
    const httpClosed = new Promise<void>((resolve, reject) => {
      this.#http.close((error) => error ? reject(error) : resolve());
    });
    await Promise.all([...this.#connections.values()].map((connection) =>
      connection.disconnect()
    ));
    for (const webSocket of this.#connections.keys()) {
      webSocket.terminate();
    }
    this.#connections.clear();
    await new Promise<void>((resolve) => this.#webSockets.close(() => resolve()));
    await httpClosed;
  }

  #originAllowed(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (typeof origin !== "string" || !origin) {
      return true;
    }
    if (this.#allowedOrigins.has(origin)) {
      return true;
    }

    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return false;
    }
    if (!originHost) {
      return false;
    }
    return [request.headers.host, request.headers["x-forwarded-host"]]
      .flatMap((value) => typeof value === "string" ? value.split(",") : [])
      .map((value) => value.trim().toLowerCase())
      .includes(originHost);
  }

  #accept(webSocket: WebSocket): void {
    const socket: BrowserSocket = {
      send: (data) => {
        if (webSocket.readyState !== WebSocket.OPEN) {
          return;
        }
        if (webSocket.bufferedAmount > MAX_OUTBOUND_BUFFER_BYTES) {
          webSocket.close(1013, "Client too slow");
          return;
        }
        webSocket.send(data);
      },
      close: (code, reason) => webSocket.close(code, reason),
    };
    const connection = new BrowserConnection(
      randomUUID(),
      socket,
      this.#services,
    );
    this.#connections.set(webSocket, connection);

    let missedHeartbeats = 0;
    webSocket.on("pong", () => {
      missedHeartbeats = 0;
    });
    const heartbeatTimer = setInterval(() => {
      if (missedHeartbeats >= this.#heartbeatMaxMissed) {
        webSocket.terminate();
        return;
      }
      missedHeartbeats++;
      webSocket.ping();
    }, this.#heartbeatIntervalMs);
    heartbeatTimer.unref();

    webSocket.on("message", (data, isBinary) => {
      if (isBinary) {
        webSocket.close(1003, "Text messages only");
        return;
      }
      if (connection.receiveText(rawDataToString(data))) missedHeartbeats = 0;
    });
    webSocket.once("close", () => {
      clearInterval(heartbeatTimer);
      this.#connections.delete(webSocket);
      void connection.disconnect().catch((error: unknown) => {
        console.error(
          `Browser disconnect cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });
  }
}

function parseUploadLength(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function sendUploadError(response: ServerResponse, error: unknown): void {
  const known = error instanceof SharedUploadError
    ? error
    : new SharedUploadError("upload_failed", "The attachment upload failed.", 500);
  if (!(error instanceof SharedUploadError)) console.error(error);
  const body = Buffer.from(`${JSON.stringify({
    error: { code: known.code, message: localizeKnownText(known.message) },
  })}\n`);
  response.writeHead(known.status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(data)).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(`${JSON.stringify(value)}\n`);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function downloadDisposition(name: string): string {
  const safe = name.replace(/[\x00-\x1f\x7f"\\]/gu, "_").toWellFormed();
  const ascii = safe.replace(/[^\x20-\x7e]/gu, "_");
  const encoded = encodeURIComponent(safe).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
