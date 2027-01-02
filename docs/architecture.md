# Architecture

English | [中文](architecture.zh-CN.md)

Grok Remote is a single-user, self-hosted PWA for controlling the Grok Build CLI 1.x from a phone or computer. The backend listens on `127.0.0.1` only; HTTPS is a separate entry layer.

```text
Browser PWA -> HTTPS entry point -> 127.0.0.1:<GROK_REMOTE_PORT>
                                      |-> shared ai-remote-upload on a Unix socket (uploads and delivery copies)
                                      `-> on-demand worker: grok agent stdio (ACP JSON-RPC)
```

The browser sees only the restricted application protocol. It receives no attachment storage paths, private upload bindings, or terminal capability.

## Modules

| Directory | Responsibility |
| --- | --- |
| `src/server` | HTTP and WebSocket entry points, authentication, origin checks, static assets, project locks, presence, and file viewing |
| `src/sessions` | Session registry and history, archive and trash marks, disk layout |
| `src/turns` | Turn execution, event stream, and tool presentation |
| `src/worker` | `grok agent` process lifecycle, ACP client, and JSON-RPC |
| `src/commands` | Slash-command catalog and execution |
| `src/projects` | Project allowlist parsing |
| `src/attachments` | Attachment path instructions for the CLI and replacement of known paths with original names |
| `src/deliveries` | Private delivery records, checked file copies, download lookup, and next-prompt feedback |
| `src/shared-upload` | Thin client for the separate `ai-remote-upload` project |
| `src/shared` | Stable interface-text keys and parameters sent by the backend |
| `src/platform` | Platform differences such as available-memory readings |
| `public/` | PWA frontend: sign-in, sessions, composer, streaming, Markdown, commands, and localization |

## Interface language

Interface text lives in `public/strings.js`. Backend notices, errors, and command results carry stable keys and parameters; the browser renders them in its current language, while server logs remain English. Existing conversation content is not redrawn when the language changes.

The platform instructions sent to Grok are always English. Attachment display lines use the fixed form `[Attachment: original-name · ID]` so optimistic and persisted messages match.

## Sessions and workers

History pages contain up to 20 complete turns with a 512 KiB soft budget after display filtering and
attachment path redaction; a single oversized turn stays complete. WebSocket compression defaults on
and can be disabled with `GROK_REMOTE_WS_COMPRESSION`. Heartbeats tolerate three unanswered probes at
30-second intervals. Returning to the foreground or regaining network access probes stale connections
and reconnects immediately when needed. Authenticated pages skip the preliminary HTTP session check
on reconnect and renew the cookie after six hours on a successful connection. Project lists, commands
and session restoration start together. Restoration preserves the timeline, waits for event catch-up,
then applies buffered live events with sequence deduplication.

A process starts only when work needs to run. If an accepted message has no worker, the backend starts one; the worker exits when the turn and queue finish. Browsing sessions or history starts no process. A session has at most one worker at a time.

After the backend accepts a message, the page may close while the turn completes and is saved. Reopening resumes the live stream or loads the completed reply.

Grok Build CLI 1.x's native on-disk session layout under `~/.grok/sessions/` is the source of truth for session metadata and conversation content (Grok Build CLI 2.x changed this layout and is not supported). The application additionally stores active-turn state, events, permission mode, native session ID, archive and trash marks, and an attachment display index containing IDs, original names, and real paths.

## File deliveries

`/deliver?path=...` links identify individual files under the same configured project directories and `~/preview` roots used by `/view`. The backend checks ordinary-file identity, sensitive names, a 25 MiB limit, and changes during reading before saving a 30-day copy through the shared upload service. All assistant segments are prepared together at turn completion. Stop and shutdown can cancel preparation.

Private per-session atomic JSON in `deliveries/` stores turn results and pending next-prompt feedback. Startup rebuilds the attachment-ID download index. History joins public results to native prompt IDs or indexes, with path-set fallback, before pagination. Live `message.updated` events precede terminal turn status and support event replay. Browser projections omit upload bindings. Rewind and permanent deletion revoke local download access; trash retains it. Downloads use authenticated `GET/HEAD /deliveries/<id>` with attachment disposition and sandbox headers.

## Permissions

Any online client may handle an approval. After the last frontend disconnects there is a 10-second grace period; when it expires, a pending approval is rejected and the turn is cancelled and marked interrupted.

With `always-approve`, approvable tools may continue while nobody is online. Questions that require a human answer, such as `ask_user_question`, still interrupt the turn.

## Security boundaries

- The backend listens on loopback only.
- WebSocket upgrades validate Origin, and token comparison is timing safe.
- Projects must be direct children of configured roots; resumed sessions revalidate their working directory.
- Grok is not advertised arbitrary `fs` or `terminal` capabilities.
- Errors containing absolute paths stay in service logs; the browser receives a path-free message.
- Real attachment paths appear only in CLI input and the private attachment index. Browser events, tools, approvals, replies, and history remove private path blocks and replace known paths with original names.
