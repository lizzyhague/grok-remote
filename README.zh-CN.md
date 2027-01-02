# Grok Remote

[English](README.md) | 中文

单用户、自托管 PWA。在手机或电脑上控制 Linux 或 macOS 主机上的 Grok Build CLI 1.x。

消息在浏览器里编完再发。后端接受后可以关掉页面，本轮由按需 Worker（`grok agent stdio`）继续跑。

> 不是官方产品，也不是多人账户。部署者是唯一受信任的使用者。

> 兼容范围：本项目仅适配 Grok Build CLI 1.x，不兼容 Grok Build CLI 2.x，且不再适配 2.x。

本应用与 Codex Remote 独立部署并使用不同入口，UI 布局、视觉和通用交互保持同步；Grok 能力差异单独适配。通用部署边界见 [`docs/deployment.zh-CN.md`](docs/deployment.zh-CN.md)。

界面提供中文和英文，默认跟随浏览器语言，选择只保存在当前浏览器中。

## 数据路径

```text
浏览器 PWA
  → HTTPS 入口（Tailscale Serve 或其它反向代理）
  → 127.0.0.1:<GROK_REMOTE_PORT> 上的 Grok Remote Node 后端
  → Unix socket 上的共享 ai-remote-upload（仅附件）
  → 仅在需要执行时：grok agent stdio（ACP JSON-RPC）
  → Grok 1.x 原生会话 ~/.grok/sessions/<按工作目录分组>/<session-id>/
```

服务只绑 `127.0.0.1`。浏览器只看见为本 PWA 准备的小协议，不会直接碰到 ACP、文件系统或终端。

## 要求

- Linux 或 macOS 主机
- Node.js 24 或更新版本
- 已安装并登录 Grok Build CLI 1.x（`grok`），不支持 2.x
- 一份项目白名单 `projects.json`（可与其它 Remote 共用，用 `GROK_REMOTE_PROJECTS_CONFIG` 指向）
- 使用附件时，需要与 Grok Remote 同一 Unix 账号运行的独立 [`ai-remote-upload`](https://github.com/lizzyhague/ai-remote-upload) 服务

部署说明见 [`docs/deployment.zh-CN.md`](docs/deployment.zh-CN.md)，含通用准备、Linux + systemd 和 macOS + launchd。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `GROK_REMOTE_TOKEN` | HTTP / WebSocket 共用的登录凭据，至少 32 个字符 |
| `GROK_REMOTE_PORT` | Node 回环端口；未设置时程序默认 3000，正式部署建议显式设置 |
| `GROK_REMOTE_ALLOWED_ORIGINS` | 额外允许的 Origin，逗号分隔 |
| `GROK_REMOTE_FRAME_ANCESTORS` | 允许嵌入界面的精确 HTTP(S) 来源，逗号分隔；未设置或为空时禁止嵌入。不接受路径、凭据、通配符或 CSP 关键字。非法值阻止启动，修改后需重启。 |
| `GROK_REMOTE_PROJECTS_CONFIG` | 项目白名单文件路径 |
| `GROK_BIN` | `grok` 可执行文件；默认从 `PATH` 查找 |
| `GROK_HOME` | 可选。Grok 的数据和会话目录；默认 `~/.grok` |
| `GROK_REMOTE_STATE_DIR` | 可选。本应用事件日志、权限模式、归档和回收站标记；默认 `~/.grok-remote` |
| `GROK_REMOTE_MAX_WORKERS` | 可选。同时活动的 Worker 上限，默认 4；到限拒绝新 Worker |
| `GROK_REMOTE_MIN_FREE_MEMORY_MB` | 可选。启动 Worker 前最低可信可用内存，默认 512；Linux 读取 `MemAvailable`，macOS 读取 `vm_stat` |
| `AI_REMOTE_UPLOAD_SOCKET` | 可选。共享上传服务 Unix socket；默认 `~/.local/share/ai-remote/upload.sock` |

真实令牌和本机项目路径不要进 git。

## 本机试运行

```bash
npm ci --include=dev
cp config/projects.example.json config/projects.json
# 编辑 config/projects.json，把示例项目根目录换成实际位置
GROK_REMOTE_TOKEN="$(openssl rand -hex 32)" \
  GROK_REMOTE_PORT=3000 \
  GROK_REMOTE_PROJECTS_CONFIG="$PWD/config/projects.json" \
  npm start
```

本地健康检查：`http://127.0.0.1:3000/healthz`。生产环境的 HTTPS 入口端口与
Node 回环端口是两项独立配置，不要求使用相同数字。

## 登录与文件查看

通过 HTTPS 入口登录。前端将令牌提交到 `POST /auth/login`，后端签发
`grok-remote-session` cookie（`HttpOnly`、`Secure`、`SameSite=Strict`、`Path=/`）。
HTTP 文件请求、交付下载、附件上传和 WebSocket 握手统一检查该 cookie；WebSocket 不再接受首帧 `auth`。
升级后各浏览器需要重新登录一次，旧版 localStorage 中的令牌会被删除。

签名凭据没有服务端到期时间，也不依赖内存会话表。保持 `GROK_REMOTE_TOKEN` 不变，
重启后登录状态仍有效；更换该值并重启会让已签发的 cookie 全部失效。
浏览器 cookie 使用 400 天的持久保存期限，并在已登录的 HTTP 请求中续存；
长期未访问、浏览器清理或删除 cookie 后需要重新登录。

文件链接使用当前应用的 HTTPS origin：

```text
https://grok.example.com/view?path=%2Fsrv%2Fprojects%2Fdemo%2FREADME.md
```

`path` 必须是 URL 编码后的主机绝对路径，相对路径返回 404。
只允许访问配置允许查看的根目录内的 `.md`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.gif`、
`.webp`、`.avif`、`.bmp`、`.ico` 文件（后缀不区分大小写）。路径越界、软链接逃逸、
目录和其它后缀均返回 404，下载使用独立的 `/deliver`，不提供目录浏览。

`/view` 在浏览器中复用 Markdown 渲染器，图片使用 `<img>`；未登录时提供登录入口并保留
目标链接。`/raw?path=...` 返回文件内容，带 `nosniff`、CSP sandbox 和 `no-store`。
Service Worker 仅缓存公开的应用静态文件，不缓存鉴权响应或文件内容。

外观和界面语言只保存在浏览器中，不发送到服务器。

## 交付文件下载

在助手回复正文中使用普通 Markdown 链接，不要放进行内代码或围栏代码块：

```markdown
[下载报告](/deliver?path=%2Fexample%2Fproject%2Freport.pdf)
```

URL 中填写单个普通文件经 URL 编码的绝对路径。`/deliver` 与 `/view` 共用允许目录：配置的项目目录和 `~/preview`。交付支持任意非敏感文件类型，单文件不超过 25 MiB；目录、敏感文件名、软链接逃逸和复制途中变动的文件都会被拒绝。`/view` 仍只预览 Markdown 和图片，同一文件可以同时给出两个链接。

整轮回复结束后，Grok Remote 通过 `ai-remote-upload` 保存独立副本，保留 30 天。多段助手回复中的路径会合并去重，每轮最多 100 个不同路径。停止回合或中止交付准备会把整批标记为中断。后端在最终回合状态之前发送 `message.updated` 结果，供前端渲染下载卡片。结果在下一条输入中通过独立的 `[AI_REMOTE_DELIVERY_RESULTS_V1]` 平台块告知模型；`/compact` 不消费回告。

实际下载使用需要登录且同源的 `GET` 或 `HEAD /deliveries/<id>`，模型不要自行编造这个 ID。下载校验登录 Cookie 和 Origin，强制作为附件保存且不缓存。过期或已不可用的副本返回 410，未知 ID 返回 404，上传服务不可用返回 503，上游内容异常返回 502。移入回收站后仍可下载；rewind 和永久删除会移除对应的本地下载授权记录。

交付私有记录和待回告保存在 `GROK_REMOTE_STATE_DIR` 下的 `deliveries/<sessionId>.json` 中。该目录应保持私有权限，迁移时与其他应用状态一起保留；其中只有元数据和上传绑定，没有文件正文。下载索引在启动时重建；删除这些状态后，即使共享上传服务仍保留副本，也会失去本地下载授权。启动时会为孤儿回合恢复中断结果。平台规则通过 `session/new` 发送，恢复已有原生会话时不会追加新规则。

## 会话整理

侧栏只列出由 Grok Remote 创建的会话。归档和回收站都是本应用自己的标记，不改 Grok CLI 的会话文件。侧栏有最近会话、已归档、回收站三个视图，交互与 Codex Remote 一致。回收站里的会话 30 天后自动永久删除。没发过第一条消息的空会话刷新后不会留在列表里。

## 附件

可通过附件按钮选择文件，把文件拖到输入区，或在输入框里粘贴文件和截图。

附件复用独立项目 [`ai-remote-upload`](https://github.com/lizzyhague/ai-remote-upload)：浏览器先通过已认证 WebSocket 申请一次性票据，再把原始字节流式发送到同源 `/attachments/upload`。Grok Remote 不复制附件存储，只保存公开元数据和附件 ID，并在任务排队、运行和等待审批期间维护租约。安装见该项目的部署说明，不要从 Codex Remote 仓库取得服务代码。

一条消息最多引用 100 个附件，单文件最多 25 MiB。上传成功后，Remote 把附件真实路径交给 Grok CLI，由 agent 按请求用可用工具读取；页面只显示附件原名，不显示存储路径。Remote 不再按 MIME 解码全文或拒绝普通文件。某种格式最终能不能读，取决于当前 Grok 版本和可用工具。

## 明确不做

- 每个会话常驻一个 Grok 进程
- 全站共用一个长驻 `grok agent`
- 浏览器直连 `grok agent serve`
- 每条消息用 `grok -p` 起一次性进程
