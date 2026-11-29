# codex-dispatch-mcp

面向 **Codex 会话（Thread ID）** 的双向通信 MCP Server 与原生文件监听回传桥，同时支持 **单会话极简协作** 与 **多分支 / 多 worktree 并发编排（全程走 MCP，无需降级）**。

> **完整技术文档**：请查看 [MCP_REFERENCE.md](./docs/MCP_REFERENCE.md)（包含架构原理、全部 9 个 MCP Tools 参数手册、多对多并发与静默 Computer Use / 外部浏览器指南、CLI 参数与排错 FAQ）。

---

## 一、核心用法

### 1. 单会话极简协作
> 绑定 Codex 会话 `<UUID>`，围绕《XXX方案》持续派单推进并验收，直到全部完成。

### 2. 多分支 / 多 worktree 并发编排（全程走 MCP，且在 Codex Desktop 项目分组原生可见）
在任意 Antigravity 会话中直接让主控 Agent：
1. 调用 **`codex_create_session(cwd=<worktree>, name="DEV: <分支名>")`** 自动创建多个干净的持久化 `thread_id`：
   - 未传 `project_cwd` 时，自动通过 `git worktree` 主仓库反查 + 只读 `$CODEX_HOME/.codex-global-state.json` 命中 Codex Desktop 左侧已注册项目分组（也可显式传 `project_cwd` 或配置 `CODEX_MCP_DEFAULT_PROJECT_CWD`），会话直接归组在 Desktop 左侧；
   - `cwd`（独立 worktree）会自动注入 `writable_roots` 授权并锁定后续派单的工作目录，保证多分支物理隔离；
2. 并行调用 **`codex_queue_send(thread_id, cwd, message)`** 扇出派单，立刻取回各路 `watch_id`（显式传 `thread_id` 绝不覆盖已绑定的 `defaultThreadId`）；
3. 当并发路数 ≥ 3 时，推荐采用 **「1 主控 AGY → N Subagent → 1:1 绑定 N Codex」** 分层模式避免主控上下文膨胀。

---

## 二、核心特性（v0.7.0）

1. **100% 静默协作 + 物理桌面独占串行锁（`exclusive_desktop`）**：
   - 推荐配置 `CODEX_MCP_DEFAULT_TRANSPORT=exec_resume` 走独立 CLI 进程静默驱动（不抢桌面窗口焦点，且避开缺少 MSIX 运行时环境的独立后台 `app-server-daemon`）。
   - 对于需要通过 Windows Computer Use（`mcp__cua_repl`）操控鼠标/键盘的任务，可在 `codex_ask` / `codex_queue_send` 中设置 `exclusive_desktop: true`——MCP 自动按 FIFO 队列串行调度防止多会话抢占键鼠，同时普通代码/外部浏览器任务继续无感并发。
   - **外部浏览器自动化**：由于 `exec_resume` 无桌面客户端内置浏览器访问宿主（`iab`），涉及网页操作时请在指令中引导 Codex 使用外部浏览器（如本机 Chrome CDP `http://127.0.0.1:9222` / `cdp-desktop`、Playwright 或 `agent-browser`）。
2. **彻底消除 `codex queue --resume` 静默假成功**：
   - 自动检测 CLI 返回的 `--resume` 唤醒失败告警（`resumeWarning`），防止退出码 0 掩盖“入队无人消费”。
   - 默认 `transport="auto"`：桌面已有会话优先走 `codex queue`，若检测到唤醒失败告警**自动无感切换为 `codex exec resume` 独立进程驱动**（也可开启 `strict_resume=true` 严格拦截报错）。
3. **自动建槽（`codex_create_session`）+ 并发安全状态隔离**：
   - 无需手动切去 Codex Desktop 点新建；支持为每个独立 `git worktree` 自动创建 1:1 干净持久化会话并记住其专属 `cwd`。
   - 并发显式传 `thread_id` 不再覆写 `defaultThreadId`；取消或关闭时同步清理 `exec_resume` 子进程树，零孤儿进程。
4. **原生操作系统文件事件监听（零轮询、零 `sleep`、不读 SQLite）**：
   - 使用 Node.js 原生 `fs.watch`（Windows IOCP / macOS `kqueue` & FSEvents / Linux `inotify`）增量读取 `$CODEX_HOME/sessions/**/rollout-*.jsonl`。
   - 自动处理多 rollout 分片滚动与旧回合滞后 `task_complete` 过滤。
5. **双入口支持（MCP Tools + Antigravity 后台异步任务唤醒 CLI）**：
   - **MCP 模式**（`dist/index.js`）：暴露 9 个 MCP 工具。
   - **CLI 桥接模式**（`dist/cli-watch.js` / `codex-session-watch`）：支持 `--transport <auto|queue|exec_resume>`，配合 Antigravity 后台命令自动唤醒 Gemini。

---

## 三、安装与构建

```bash
cd e:\Project\neak\ai-tools\codex-dispatch-mcp
pnpm install
pnpm run typecheck && pnpm run build && pnpm test
```

---

## 四、MCP 客户端配置

在 Antigravity 全局配置 `~/.gemini/config/mcp_config.json` 中添加：

```json
{
  "mcpServers": {
    "codex-dispatch": {
      "command": "node",
      "args": [
        "e:/Project/neak/ai-tools/codex-dispatch-mcp/dist/index.js"
      ],
      "env": {
        "CODEX_MCP_DEFAULT_TIMEOUT_SEC": "900",
        "CODEX_MCP_WAIT_WINDOW_SEC": "45",
        "CODEX_MCP_DEFAULT_RESUME": "true",
        "CODEX_MCP_DEFAULT_TRANSPORT": "exec_resume"
      }
    }
  }
}
```

### 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `CODEX_HOME` | `~/.codex` | Codex 根目录（据此定位 `sessions/` 下的 rollout JSONL） |
| `CODEX_BIN` | 自动探测 | 自定义 `codex` 可执行文件或脚本路径 |
| `CODEX_MCP_DEFAULT_TIMEOUT_SEC` | `900` | 后台原生监听总超时秒数 |
| `CODEX_MCP_WAIT_WINDOW_SEC` | `45` | 单次 MCP 工具阻塞等待窗口秒数（防客户端超时） |
| `CODEX_MCP_DEFAULT_RESUME` | `true` | 调用 `codex queue` 时是否默认附带 `--resume` |
| `CODEX_MCP_DEFAULT_TRANSPORT` | `auto` | 默认传输策略（`auto` / `queue` / `exec_resume`） |
| `CODEX_MCP_DEFAULT_PROJECT_CWD` | 未设置 | 自动反查未命中任何桌面项目时可选回退的默认 Desktop 项目根 |

---

## 五、暴露的 MCP Tools（共 9 个）

1. **`codex_create_session`**：在指定 `cwd`（如 `git worktree`）冷启动创建干净持久化 Codex 会话并返回 `threadId`。
2. **`codex_bind`**：绑定、查看或清除（`clear: true`）默认 Codex 会话 `thread_id`。
3. **`codex_sessions`**：扫描 `$CODEX_HOME/sessions` 列出已有会话（纯文件系统，不读 SQLite）。
4. **`codex_ask`**：派单并等待回传（支持 `transport`、`strict_resume`、`wait_window_sec`）。
5. **`codex_queue_send`**：异步派单立刻返回 `watch_id`，适合多路并发扇出。
6. **`codex_wait_reply`**：接力等待指定 `watch_id`（或 `thread_id`）捕获完成事件并回传结果。
7. **`codex_watch_list`**：列出所有活跃与历史监听任务及传输通道状态，便于并发总控盘点。
8. **`codex_watch_status`**：查看指定 `watch_id` 的当前监听状态与近期事件摘要。
9. **`codex_watch_cancel`**：取消监听并立即释放系统 `fs.watch` 句柄与关联子进程树。
