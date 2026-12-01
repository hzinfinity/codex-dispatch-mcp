# 项目核心上下文：codex-dispatch-mcp

## 1. 项目概述

- **仓库目录**：`agents-dispatch-mcp`（包名：`codex-dispatch-mcp`，当前版本：`0.6.1`）
- **核心定位**：面向 **Codex 会话（Thread ID）** 的双向通信 MCP Server 与原生文件事件回传桥，支持 **单会话协作** 与 **多分支 / 多 `git worktree` 真并发编排**。
- **双入口形态**：
  1. **MCP Server**（`src/index.ts` → `dist/index.js`）：基于 `StdioServerTransport` 暴露 9 个 MCP Tools（诊断日志严格只写 `stderr`，避免污染 stdio 协议流）。
  2. **独立 CLI 桥**（`src/cli-watch.ts` → `dist/cli-watch.js`，bin：`codex-session-watch`）：单次直等 `task_complete` 输出 JSON/文本后退出，配合上层 Agent 后台异步任务唤醒机制。

---

## 2. 技术栈与工程配置

- **运行时**：Node.js `>= 20.0.0`，纯 ESM（`"type": "module"`）
- **语言与构建**：TypeScript `5.8`（`target: ES2022`、`module/moduleResolution: NodeNext`、`strict: true`），输出至 `dist/`
- **核心依赖**：`@modelcontextprotocol/sdk`、`zod`（其余全部使用 Node.js 内置模块，保持零多余外部依赖）
- **测试框架**：Vitest（`tests/**/*.test.ts`，`testTimeout: 30000`）
- **常用命令**：
  - `pnpm run typecheck` — 类型检查（`tsc --noEmit`）
  - `pnpm run build` — 编译输出 `dist/`（注意：`tests/mcp-e2e.test.ts` 直接启动 `dist/index.js` 与 `dist/cli-watch.js`，跑全量测试前需先 `build`）
  - `pnpm test` — 运行 Vitest 全部单测与 E2E 测试
  - `pnpm run dev` — 通过 `tsx` 直接运行 `src/index.ts`

---

## 3. 目录结构与核心模块职责

| 路径 | 职责说明 |
| --- | --- |
| `src/index.ts` | MCP Server 主入口：加载配置、挂载 `StdioServerTransport`、监听 `SIGINT`/`SIGTERM` 触发 `manager.shutdown()` |
| `src/server.ts` | 使用 `McpServer` + `zod` 注册 9 个 MCP Tools 与 `SERVER_INSTRUCTIONS` |
| `src/cli-watch.ts` | 独立 CLI 入口（支持 `--thread`/`--message`/`--message-stdin`/`--watch-only`/`--transport`/`--format`） |
| `src/bridge-manager.ts` | `SessionBridgeManager` 核心编排器：管理 `watches` 状态表、`sessionMeta` 缓存、`defaultThreadId`、双通道路由与分段等待窗口 |
| `src/codex-app-server.ts` | 通过 `codex app-server --stdio` JSON-RPC 2.0 创建 `source=vscode` 的 Codex Desktop 原生可见会话 |
| `src/codex-queue.ts` | 封装 `codex queue --thread ... --resume` 及 `detectResumeWarning()`（拦截退出码 0 的唤醒失败静默假成功） |
| `src/codex-exec-bridge.ts` | 封装 `codex exec`（非桌面可见建槽备选）与 `codex exec resume --json --all`（独立进程驱动） |
| `src/rollout-watcher.ts` | 基于原生 `fs.watch` 增量监听 rollout JSONL，支持三层 watcher 防护、自动分片切换与防旧回合误判 |
| `src/rollout-parser.ts` | `parseRolloutLine()` 与 `RolloutJsonlParser` 行缓冲解析器，提取 `task_started`/`task_complete`/`turn_aborted`/`token_count` 及兜底回复 |
| `src/session-locator.ts` | 纯文件系统扫描 `$CODEX_HOME/sessions/**/rollout-*.jsonl`、读 `session_index.jsonl` 标题、只读解析新版 `.codex-global-state.sqlite`/`state_*.sqlite`（兼容旧版 `.codex-global-state.json`）+ `git worktree` 反查 Desktop 项目根 |
| `src/codex-binary.ts` | 跨平台 `codex` 二进制探测（Windows 自动穿透 `.cmd/.ps1` 直调底层 `codex.js`）与 `killProcessTree()` 进程树清理 |
| `src/config.ts` | 环境变量解析为 `BridgeConfig` |
| `src/types.ts` | 全量 TypeScript 核心接口与类型定义 |
| `tests/*.test.ts` | 覆盖 `codex-queue`、`codex-app-server`、`bridge-manager`、`rollout-parser`、`rollout-watcher` 与 `mcp-e2e` 端到端测试 |

---

## 4. 关键设计原理与架构约束（开发红线）

修改或扩展本仓库时，**必须遵守**以下核心设计约束：

1. **零轮询、零 `sleep`、绝不写入 Codex 私有状态**
   - 所有会话发现与状态回传必须纯文件系统 + 原生 `fs.watch`（Windows IOCP / macOS kqueue & FSEvents / Linux inotify）实现，不依赖线程 SQLite。
   - `$CODEX_HOME/.codex-global-state.sqlite` / `state_*.sqlite`（仅用于只读查询 Desktop 项目列表）、`.codex-global-state.json` 与 `session_index.jsonl` **仅允许严格只读解析**（`readOnly: true`），严禁修改或写入 Codex Desktop 私有状态。
2. **先挂监听，再发消息（消除竞态窗口）**
   - `sendAndWatch()` 必须先记录当前 rollout 文件字节偏移 `startOffset` 并挂载 `watchRolloutCompletion()`，再触发 `queue` 或 `exec_resume` 派单；派发新消息时固定 `requireNewTurn: true`，过滤发送前旧回合的滞后 `task_complete`。
3. **杜绝 `codex queue --resume` 静默假成功**
   - `queue` 通道返回码为 0 时仍须经 `detectResumeWarning()` 检查。
   - `transport="auto"` 下：新建会话默认 `preferredTransport="exec_resume"`；已有会话若命中 `resumeWarning`（且未启用 `strict_resume`），必须保留已挂起的 `fs.watch` 不丢弃，直接将 `preferredTransport` 升级为 `exec_resume` 并拉起独立进程接管。
   - 注意：`codex exec resume` 不支持 `-C` 参数，工作目录必须通过 `spawn(..., { cwd })` 传递，可写目录通过 `-c sandbox_workspace_write.writable_roots=[...]` 注入。
4. **Desktop 项目归组与 Worktree 物理隔离解耦**
   - `codex_create_session` 默认以 `clientInfo.name = "codex_vscode"` 走 `app-server` 握手创建 `source=vscode` 会话。
   - `projectCwd`（显式传入或经 `git rev-parse --git-common-dir` 自动反查 Desktop `local-projects`）写入 `thread/start.cwd` 负责 Desktop 侧边栏归组；实际施工目录 `worktreeCwd` 注入 `writable_roots` / `sandboxPolicy.writableRoots` 并缓存于 `sessionMeta[threadId].cwd` 锁定后续派单目录。
5. **分段等待窗口与 `isError` 语义**
   - 单次等待窗口（`wait_window_sec`，默认 45s）到期但后台监听仍在运行时，返回 `status: "watching"`、`timedOutWaitWindow: true` 与 `watchId`，**MCP 响应严禁标记 `isError: true`**（仅 `error` / `timeout` 或异常才标 `isError: true`）。
6. **并发安全与零孤儿进程**
   - 已绑定 `defaultThreadId` 后，并发调用显式传入其他 `thread_id` **绝不能覆盖** `defaultThreadId`。
   - 取消监听（`cancelWatch`）或服务关闭（`shutdown`）时，必须同步关闭所有 `fs.watch` 句柄并通过 `killProcessTree()` 终止整棵子进程树。
7. **ESM 相对导入规范**
   - `moduleResolution: NodeNext` 下，所有 `src/` 内部相对导入必须带 `.js` 后缀（例如 `import { loadConfig } from './config.js';`）。

---

## 5. MCP 工具清单（9 个）与环境变量

- **9 个 MCP Tools**：`codex_create_session`、`codex_bind`、`codex_sessions`、`codex_ask`、`codex_queue_send`、`codex_wait_reply`、`codex_watch_list`、`codex_watch_status`、`codex_watch_cancel`。
- **环境变量**：
  - `CODEX_HOME`（默认 `~/.codex`）
  - `CODEX_BIN`（默认自动探测）
  - `CODEX_MCP_DEFAULT_TIMEOUT_SEC`（默认 `900`）
  - `CODEX_MCP_WAIT_WINDOW_SEC`（默认 `45`）
  - `CODEX_MCP_DEFAULT_RESUME`（默认 `true`）
  - `CODEX_MCP_DEFAULT_TRANSPORT`（默认 `auto`，可选 `auto` / `queue` / `exec_resume`）
  - `CODEX_MCP_DEFAULT_PROJECT_CWD`（可选，未命中桌面项目时的兜底根目录）
