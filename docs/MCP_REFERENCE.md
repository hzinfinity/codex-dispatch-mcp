# `codex-dispatch-mcp` 技术参考文档（v0.8.1）

> 面向 **Codex 会话（Thread ID）** 的静默双向通信 MCP Server 与原生文件监听回传桥。支持「单会话极简协作」、「1 主控 → N Subagent → N Codex 多对多并发编排」以及「静默 Windows Computer Use + 外部浏览器协同」。

---

## 1. 概述与定位

### 1.1 核心定位
`codex-dispatch-mcp` 用于在 **Antigravity**（主控 / 多 Subagent）与 **Codex** 之间建立可靠、零轮询、可追踪的双向协作通道：
- **静默执行不抢焦点**：推荐使用 `exec_resume` 通道拉起独立 `codex exec resume` 进程执行，不弹出或抢占桌面客户端窗口焦点，适合两个 Agent 后台静默协作。
- **桌面可见与共享持久化**：新建会话默认通过 `codex app-server --stdio` 以 `source=vscode` 创建，写入同一份 `$CODEX_HOME/sessions/**/rollout-*.jsonl`，可直接在 Codex Desktop 左侧对应项目分组中查看与人工接管。
- **原生文件监听回传**：使用 Node.js 原生 `fs.watch`（Windows IOCP / macOS kqueue & FSEvents / Linux inotify）增量读取 rollout JSONL，**零轮询、零 `sleep`、不读写 SQLite**。
- **桌面键鼠防冲突**：提供 `exclusive_desktop` FIFO 互斥排队锁，保障操作物理键鼠的 Computer Use 任务有序串行，同时不影响普通编码与外部浏览器任务并发执行。

### 1.2 执行通道能力对比（实机验证结论）

| 执行通道 | 静默度（不抢焦点） | 通用命令与改代码 | Windows Computer Use (`mcp__cua_repl`) | Codex 桌面内置浏览器 (`iab`) | 外部浏览器（Chrome CDP / Playwright） |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`exec_resume`（推荐主力）** | ✅ 100% 静默 | ✅ 正常 | ✅ 正常（需 Codex Desktop 后台提供 CUA 管道） | ❌ 不可用（无桌面 Browser Access Host） | ✅ 正常 |
| **`queue`（独立后台 daemon）** | ✅ 静默 | ❌ 易因缺少 MSIX 运行时被拒绝 | ❌ 失败 | ❌ 失败 | ⚠️ 受限于命令执行环境 |
| **Codex Desktop 原生 UI 窗口** | ❌ 若靠 UIA 切窗会短暂抢焦点 | ✅ 正常 | ✅ 正常 | ✅ 正常 | ✅ 正常 |

---

## 2. 系统架构与通信原理

### 2.1 整体协作架构

```mermaid
flowchart LR
    Master["Antigravity 主控会话"] -->|"invoke_subagent / send_message"| SubA["AGY Subagent a"]
    Master -->|"invoke_subagent / send_message"| SubB["AGY Subagent b"]
    Master -->|"codex_create_session / codex_watch_list / codex_archive_session"| MCP["codex-dispatch-mcp (v0.8.1 - 10 Tools)"]
    Master -.->|"ConversationService 归档 AGY 会话"| AGYArchive["Antigravity 会话归档"]

    SubA -->|"codex_ask / codex_queue_send / codex_wait_reply"| MCP
    SubB -->|"codex_ask / codex_queue_send / codex_wait_reply"| MCP

    MCP -->|"app-server --stdio (thread/start / thread/archive)"| AppServer["codex app-server (source=vscode)"]
    AppServer -->|"建槽 / 归档状态同步"| Store["$CODEX_HOME/sessions/**/rollout-*.jsonl"]

    MCP -->|"普通任务并发: codex exec resume"| CodexA["Codex 会话 a (静默执行)"]
    MCP -->|"exclusive_desktop=true: FIFO 队列串行"| CodexB["Codex 会话 b (桌面独占)"]

    CodexA -->|"追加回合事件"| Store
    CodexB -->|"追加回合事件"| Store
    Store -->|"原生 fs.watch 增量偏移监听"| MCP

    CodexA -->|"外部浏览器任务"| ExtBrowser["Chrome CDP / Playwright / agent-browser"]
    CodexB -->|"物理桌面键鼠操控"| WinCUA["Windows Computer Use (mcp__cua_repl)"]
    Store -.->|"共享持久化与项目分组"| Desktop["Codex Desktop 侧边栏"]
```

### 2.2 全生命周期调度流程图（v0.8.1）

```mermaid
flowchart TD
    S1["1. 建槽与归组: codex_create_session(cwd, name)"] --> S2["反查 git worktree 与 app-server project/list 匹配 project_cwd 并注入 writable_roots"]
    S2 --> S3["codex app-server --stdio 执行 thread/start 与 thread/name/set (Desktop 立即可见)"]
    S3 --> S4["2. 派单前预挂监听: 记录 rollout-*.jsonl 字节偏移并挂起原生 fs.watch"]

    S4 --> D1{"是否设置 exclusive_desktop=true ?"}
    D1 -->|"否 (普通编码 / 外部浏览器)"| E1["并发直发: codex exec resume (或 auto 模式 queue 告警自愈切换 exec_resume)"]
    D1 -->|"是 (Windows Computer Use 键鼠操作)"| L1["进入 desktopLockQueue FIFO 排队 (状态: queued)"]
    L1 --> L2["获得物理桌面锁 (状态: held) 后拉起 exec_resume 操控 mcp__cua_repl"]
    L2 --> L3["本轮完成释放桌面锁 (状态: released) 并唤醒队列下一任务"]

    E1 --> W1["3. 原生事件监听: RolloutWatcher 增量解析 JSONL (过滤旧回合与追踪新分片)"]
    L3 --> W1

    W1 --> D2{"45s 安全等待窗口内捕获 task_complete / turn_aborted ?"}
    D2 -->|"否 (仍在执行)"| W2["返回 status=watching 与 watch_id (后台监听不中断)"]
    D2 -->|"是 (本轮结束)"| R1["4. 回传完整回复、耗时与 token 统计供主控或 Subagent 验收"]
    W2 -->|"调用方无轮询接力: codex_wait_reply(watch_id)"| W1

    R1 --> D3{"验收是否全部通过 ?"}
    D3 -->|"未通过 (继续追单)"| S4
    D3 -->|"全部通过 (进入收口)"| A1["5. 双侧归档: 调用 codex_archive_session(thread_id)"]
    A1 --> A2["自动取消本会话活跃 fs.watch、终止关联子进程并解绑 defaultThreadId"]
    A2 --> A3["app-server 执行 thread/archive (遇 Windows 文件锁最多退避重试 3 次, 可选 unarchive 恢复)"]
    A3 --> A4["主控调用 Antigravity ConversationService 归档 AGY 会话 (双侧闭环完成)"]
```

### 2.3 关键底层机制

1. **零轮询原生监听（`RolloutWatcher`）**
   - 派单前先记录目标 `rollout-*.jsonl` 的当前字节偏移 `startOffset` 并挂起 `fs.watch`，再下发指令，避免错过极快返回。
   - `requireNewTurn = true` 时自动过滤派单前旧回合滞后写入的 `task_complete` 事件，并在跨天或压缩产生新分片（`_segment.jsonl`）时自动切换跟踪最新分片。
   - 单次 MCP 工具等待窗口默认 45 秒（防客户端超时）；超时后返回 `status: "watching"` 与 `watchId`，后台监听不中断，调用方用 `codex_wait_reply(watch_id)` 接力续等即可。

2. **桌面可见建槽、项目自动归组与标题保障（`codex app-server --stdio`）**
   - `codex_create_session`（`desktop_visible=true`）启动 `codex app-server --stdio`（透传 `CODEX_HOME`），依次执行 `initialize` → `project/list` → `thread/start` → `thread/name/set` → `turn/start`。
   - 优先通过官方 `app-server` 的 `project/list` RPC 获取最新 Codex Desktop 项目列表（旧版 CLI 不支持时无缝回退只读 `$CODEX_HOME/.codex-global-state.json`，**100% 零 SQLite 接触**），按「`project_cwd` 显式指定 → `cwd` 直接匹配 → `git worktree` 反查主仓库匹配 → `CODEX_MCP_DEFAULT_PROJECT_CWD` 兜底」顺序把会话归入 Codex Desktop 左侧对应项目分组，同时将独立 worktree 目录写入 `writable_roots` 授权可写；单线开发直接传项目根目录即可，无需创建额外 `*-wt` worktree 目录。
   - **标题三层保障**：MCP 入口强制填写 `name` 任务概要；未传 `init_prompt` 时自动使用携带标题的中文握手句（`任务初始化：<name>。请仅回复 READY。`）避免侧边栏显示英文样板句；若通过内部 API 创建了未命名会话，首次通过 `codex_ask` / `codex_queue_send` 派发真实任务时自动提炼概要并异步调用 `thread/name/set` 补设标题。

3. **物理桌面独占互斥锁（`exclusive_desktop`）**
   - 锁状态流转：`none`（非独占） / `queued`（排队中） → `held`（持锁执行中） → `released`（已释放）。
   - 当存在持有者（`desktopLockHolderWatchId`）时，后续申请 `exclusive_desktop: true` 的任务进入 FIFO `desktopLockQueue`，不会立即拉起子进程或启动超时倒计时。
   - 前序任务进入终态（`completed` / `aborted` / `cancelled` / `timeout` / `error`）时自动释放锁并唤醒队头任务；队头被唤醒时会**重新定位最新 rollout 文件与字节偏移**后再挂起监听并派单。
   - 排队期间调用 `codex_watch_cancel(watch_id)` 会立刻从队列摘除并标为 `cancelled`。

---

## 3. 安装、构建与 MCP 配置

### 3.1 安装与验证
```bash
cd e:\Project\neak\ai-tools\codex-dispatch-mcp
pnpm install
pnpm run typecheck && pnpm run build && pnpm test
```

### 3.2 Antigravity 客户端配置（`~/.gemini/config/mcp_config.json`）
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

> **提示**：修改 `dist/` 或 `mcp_config.json` 后，需重启 Antigravity 或重载 MCP 服务实例使其加载最新配置。

### 3.3 环境变量一览

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_HOME` | `~/.codex` | Codex 根目录（定位 `sessions/` 与 Desktop 项目列表，并透传给 `app-server`） |
| `CODEX_BIN` | 自动探测 | 自定义 `codex` CLI 可执行文件或脚本路径（Windows 默认通过 `where.exe codex` 查找） |
| `CODEX_MCP_DEFAULT_TIMEOUT_SEC` | `900` | 后台原生文件监听总超时秒数（正整数） |
| `CODEX_MCP_WAIT_WINDOW_SEC` | `45` | 单次 MCP 调用阻塞等待窗口秒数（正整数） |
| `CODEX_MCP_DEFAULT_RESUME` | `true` | 调用 `codex queue` 时是否默认附带 `--resume` |
| `CODEX_MCP_DEFAULT_TRANSPORT` | `auto`（推荐设为 `exec_resume`） | 默认传输策略：`auto` / `queue` / `exec_resume` |
| `CODEX_MCP_DEFAULT_PROJECT_CWD` | 未设置 | 自动反查未命中任何桌面项目时可选回退的默认 Desktop 项目根路径 |

---

## 4. MCP Tools 全量参考手册（共 10 个）

### 4.1 `codex_create_session` — 创建持久化 Codex 会话
在指定目录冷启动创建全新的持久化 Codex 会话并返回 `threadId`、`rolloutFile` 与桌面可见性提示。

| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `cwd` | `string` | **必填**（非空） | 实际施工的工作目录（单线开发直接传项目根目录；多分支并发时传独立 `git worktree` 路径） |
| `project_cwd` | `string` | 可选 | Codex Desktop 左侧已添加的主项目根目录，用于精确归组 |
| `auto_detect_project_cwd` | `boolean` | `true` | 未传 `project_cwd` 时是否自动通过 `git worktree` 反查 Desktop 项目根 |
| `writable_roots` | `string[]` | 可选 | 额外授权可写的目录路径列表 |
| `name` | `string` | **必填**（非空） | 会话标题（简洁的任务概要或分支名，如 `"排查游戏内存增长"` / `"DEV: feature-x"`），直接显示在 Codex Desktop 侧边栏 |
| `desktop_visible` | `boolean` | `true` | 是否通过 `app-server --stdio` 以 `source=vscode` 创建使其在 Desktop 可见（设为 `false` 会在 Desktop 侧边栏隐藏） |
| `init_prompt` | `string` | 可选 | 初始化握手提示词（默认发送含任务标题的简短就绪握手） |
| `sandbox` | `enum` | 可选 | 沙箱策略：`read-only` / `workspace-write` / `danger-full-access` |
| `model` | `string` | 可选 | 指定模型名称 |
| `profile` | `string` | 可选 | Codex 配置 profile（仅 `desktop_visible=false` 时生效） |
| `skip_git_repo_check` | `boolean` | 可选 | **非 Git 目录务必设为 `true`** |
| `config_overrides` | `string[]` | 可选 | 透传 `-c key=value` 配置覆盖项 |
| `timeout_sec` | `integer` | `90`（`1..600`） | 初始化握手超时秒数 |
| `bind` | `boolean` | `false` | 是否绑定为默认会话（多并发场景保持 `false`） |

**关键返回字段**：`threadId`、`name`、`cwd`、`projectCwd`、`projectCwdAutoDetected`、`writableRoots`、`rolloutFile`、`initialReply`、`source`（`vscode` / `exec`）、`desktopVisible`、`desktopVisibilityHint`、`preferredTransport`、`bound`。

---

### 4.2 `codex_bind` — 绑定、查看或清除默认会话
| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `thread_id` | `string` | 可选 | 要绑定的会话 Thread ID；不传且 `clear=false` 时返回当前绑定状态 |
| `clear` | `boolean` | `false` | 设为 `true` 清除当前默认绑定 |

---

### 4.3 `codex_sessions` — 列出本机 Codex 会话
扫描 `$CODEX_HOME/sessions` 下的 rollout JSONL 文件并关联 `$CODEX_HOME/session_index.jsonl` 中的会话标题（不读 SQLite）。

| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `limit` | `integer` | `20`（`1..100`） | 返回的最大会话条数（按最近修改时间倒序） |
| `thread_id_prefix` | `string` | 可选 | 按 Thread ID 前缀筛选 |

---

### 4.4 `codex_ask` — 派单并同步等待回传
向目标会话发送指令并阻塞等待最多 `wait_window_sec` 秒；若未完成则返回 `status: "watching"` 与 `watchId` 供接力续等。

| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `thread_id` | `string` | 可选 | 目标 Thread ID（未传则使用 `codex_bind` 绑定的默认会话；并发场景必须显式传参） |
| `message` | `string` | **必填**（非空） | 投递给 Codex 的任务指令或问题 |
| `transport` | `enum` | 可选（配置默认值） | 传输策略：`auto` / `queue` / `exec_resume` |
| `strict_resume` | `boolean` | `false` | 走 `queue` 时若出现 `--resume` 唤醒告警是否直接报错拦截 |
| `fallback_on_resume_warning` | `boolean` | `true` | `transport=auto` 且检测到 `--resume` 告警时是否自动切为 `exec_resume` |
| `resume` | `boolean` | `true` | 走 `queue` 时是否附带 `--resume` |
| `cwd` | `string` | 可选 | 目标工作目录（未传时沿用会话记录的 `cwd`） |
| `writable_roots` | `string[]` | 可选 | 额外授权可写目录列表 |
| `model` | `string` | 可选 | 指定模型名称 |
| `profile` | `string` | 可选 | Codex 配置 profile（仅 `queue` 生效） |
| `skip_git_repo_check` | `boolean` | 可选 | 非 Git 目录务必设为 `true` |
| `config_overrides` | `string[]` | 可选 | `-c key=value` 配置覆盖项 |
| `remote` | `string` | 可选 | 远端 app-server 地址 |
| `remote_auth_token_env` | `string` | 可选 | 远端鉴权 token 环境变量名 |
| `timeout_sec` | `integer` | `900`（`1..7200`） | 后台监听总超时秒数 |
| `wait_window_sec` | `integer` | `45`（`0..300`） | 本次调用阻塞等待窗口秒数（`0` 表示一直等到结束或总超时） |
| `exclusive_desktop` | `boolean` | `false` | 设为 `true` 时申请物理桌面键鼠独占锁并按 FIFO 排队串行 |

**关键返回字段**：`watchId`、`threadId`、`status`（`watching` / `completed` / `aborted` / `timeout` / `cancelled` / `error`）、`transportUsed`、`exclusiveDesktop`、`desktopLockState`、`lastAgentMessage`、`durationMs`、`tokenUsage`、`timedOutWaitWindow`、`nextAction`。

---

### 4.5 `codex_queue_send` — 异步派单立即返回（适合并发扇出）
先挂起原生 `fs.watch` 并发送指令，**不阻塞等待执行结果**，立即返回 `watchId`、`desktopLockState` 与 `desktopQueuePosition`。

- **入参**：与 `codex_ask` 相同，**不含 `wait_window_sec`**（支持 `exclusive_desktop`）。
- **注意**：显式传入 `thread_id` 不会覆盖已绑定的 `defaultThreadId`。

---

### 4.6 `codex_wait_reply` — 接力等待任务完成
| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `watch_id` | `string` | 可选 | 由 `codex_ask` 或 `codex_queue_send` 返回的监听 ID |
| `thread_id` | `string` | 可选 | 未传 `watch_id` 时，直接按 Thread ID（或默认绑定会话）接管监听下一回合 |
| `from_offset` | `integer` | 可选（`>= 0`） | 按 `thread_id` 接管监听时的起始字节偏移 |
| `timeout_sec` | `integer` | 可选（`1..7200`） | 后台监听总超时秒数 |
| `wait_window_sec` | `integer` | 可选（`0..300`） | 本次调用阻塞等待窗口秒数 |

---

### 4.7 `codex_watch_list` — 盘点全部并发监听与桌面锁状态
| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `status` | `enum` | 可选 | 筛选状态：`watching` / `completed` / `aborted` / `timeout` / `cancelled` / `error` |
| `limit` | `integer` | `30`（`1..200`） | 返回的最大任务条数 |

**返回要点**：除 `total`、`watchingCount`、`defaultThreadId`、`watches` 列表外，还返回全局锁视图 **`desktopLockHolderWatchId`** 与 **`desktopQueueLength`**，每条记录包含 `exclusiveDesktop` 与 `desktopLockState`。

---

### 4.8 `codex_watch_status` — 查询单个监听实时进度
| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `watch_id` | `string` | **必填**（非空） | 目标监听 ID |
| `tail_events` | `integer` | `10`（`0..30`） | 返回最近捕获的 rollout 事件摘要条数 |

---

### 4.9 `codex_watch_cancel` — 取消监听、出队或终止子进程
| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `watch_id` | `string` | **必填**（非空） | 要取消的监听 ID |

若任务仍在 `desktopLockQueue` 排队，会立刻从队列摘除；若已在执行 `exec_resume`，会同步终止关联子进程树并关闭 `fs.watch` 句柄（不影响保留原 Codex 会话数据）。

---

### 4.10 `codex_archive_session` — 归档或恢复 Codex 会话
基于官方 `codex app-server --stdio` 的 `thread/archive` / `thread/unarchive` JSON-RPC 接口执行归档或恢复（不触碰 SQLite）。归档前自动取消该会话在本 MCP 内的活跃 `fs.watch` 与关联子进程，并在命中 `defaultThreadId` 时自动解绑。

| 参数名 | 类型 | 默认值 / 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `thread_id` | `string` | 可选 | 目标 Thread ID（已用 `codex_bind` 绑定时可省略） |
| `unarchive` | `boolean` | `false` | 设为 `true` 时调用 `thread/unarchive` 取消归档恢复会话 |
| `timeout_sec` | `integer` | `30`（`1..300`） | JSON-RPC 归档超时秒数 |
| `config_overrides` | `string[]` | 可选 | `-c key=value` 配置覆盖项 |

**关键返回字段**：`threadId`、`action`（`archive` / `unarchive`）、`archived`、`cancelledWatchIds`、`unboundDefault`、`attempts`、`rolloutFile`、`hint`。

> **重要说明**：不可让 Codex 在自身仍在执行的回合内归档自己；若目标会话正在 Codex Desktop UI 中被点开占用，Windows 文件锁可能阻止外部归档（遇到瞬态占锁会自动退避重试最多 3 次，持久占锁会提示在桌面端切走页签或手动归档）。

---

## 5. 五大典型协同模式与最佳实践

### 5.1 模式一：单会话极简协作
1. 调用 `codex_bind(thread_id="<UUID>")` 绑定目标会话。
2. 直接调用 `codex_ask(message="...")` 持续派单并验收。
3. 遇到长任务返回 `status: "watching"` 时，复用返回的 `watch_id` 调用 `codex_wait_reply(watch_id="<watch_id>")` 接力等待，**严禁手写 `sleep` 或轮询循环**。

### 5.2 模式二：多分支 / 多对多并发编排（1 主控 → N Subagent → N Codex）
- **防止上下文膨胀**：当并发路数 $\ge 3$ 时，主控 Antigravity 会话保持轻量化（维护路由表、冲突仲裁、统一汇报），为每路拉起独立 Subagent（需开启 `EnableMCPTools: true`），由 Subagent 专职负责与对应的 Codex 会话交互并回传精炼摘要。
- **并发防串台铁律**：
  1. 严禁 Subagent 或并发调用方执行 `codex_bind`；每次调用必须显式传 `thread_id` 与 `cwd`。
  2. 同一时刻不要对**同一个** Codex `thread_id` 并发写入两条指令；多对多交叉调度应确保同一时刻每个目标 `thread_id` 至多接收 1 条任务（例如 `A→b`、`B→c`、`C→a` 循环交叉映射）。
  3. 非 Git 仓库目录务必传 `skip_git_repo_check: true`。

### 5.3 模式三：静默 Windows Computer Use + `exclusive_desktop` 串行防冲突
- **前置条件**：本机需保持 Codex Desktop 在后台运行（提供 `codex-computer-use-swift` 运行时管道），此时 `exec_resume` 进程即可静默调通 `mcp__cua_repl` 操控 Windows 桌面应用。
- **串行排队**：凡涉及真实桌面鼠标点击、键盘输入、窗口焦点操作的任务，派单时传 **`exclusive_desktop: true`**；MCP 会自动将多路桌面操作按 FIFO 顺序串行化，不操作桌面键鼠的普通编码任务保持 `false` 继续并发。

### 5.4 模式四：外部浏览器自动化协作
由于 `exec_resume` 进程没有 Codex Desktop 内置浏览器宿主（`iab`），**不要让 Codex 在 `exec_resume` 下调用内置浏览器**；请在派单指令中明确引导其使用外部浏览器方案：
- **Chrome CDP 复用（推荐，配合本仓库 `cdp-desktop`）**：引导 Codex 连接已开启调试端口的本机 Chrome（`http://127.0.0.1:9222/json/version`，注意绕过 localhost 代理）。
- **Playwright / `agent-browser`**：直接由 Codex 启动独立浏览器或无头/有头 Playwright 会话完成页面交互与截图验收。

### 5.5 模式五：任务收口与双侧自动归档
1. 等待 Codex 末轮任务完全结束并验收完毕（切勿在 Codex 自身仍在运行回合时让它自归档）。
2. 主控调用 `codex_archive_session(thread_id="<UUID>")` 清理本 MCP 活跃监听并归档 Codex 会话；若需恢复可传 `unarchive: true`。
3. 随后主控调用 Antigravity 内置 `ConversationService/UpdateConversation({"conversationId": "<AGY_ID>", "annotations": {"archived": true}})`，实现双侧会话同步归档。

---

## 6. 独立 CLI 桥接模式（`codex-session-watch`）

适用于需要交给终端命令行或 Antigravity 后台命令直接挂起等待唤醒的场景（入口：`dist/cli-watch.js`）。

```bash
codex-session-watch --thread <THREAD_ID> --message "<TEXT>" [选项]
codex-session-watch --thread <THREAD_ID> --watch-only [选项]
```

| CLI 参数 | 简写 | 说明 |
| :--- | :--- | :--- |
| `--thread <ID>` | `-t` | **必填**，目标 Codex 会话 Thread ID |
| `--message <TEXT>` | `-m` | 要发送的指令内容（与 `--message-stdin` / `--watch-only` 配合使用） |
| `--message-stdin` | — | 从标准输入 `stdin` 读取完整多行指令内容 |
| `--watch-only` | — | 不发新消息，仅通过 `fs.watch` 监听下一条 `task_complete` |
| `--transport <MODE>` | — | 传输策略：`auto` / `queue` / `exec_resume` |
| `--resume` / `--no-resume` | — | 控制 `codex queue` 是否附带 `--resume` |
| `--cwd <DIR>` | `-C` | 指定工作目录 |
| `--profile <NAME>` | `-p` | 传递给 `codex queue` 的配置 profile |
| `--remote <ADDR>` | — | 传递给 `codex queue` 的远端 app-server 地址 |
| `--timeout <SEC>` | — | 监听超时秒数（默认读取 `CODEX_MCP_DEFAULT_TIMEOUT_SEC` 或 `900`） |
| `--format <json\|text>` | — | 输出格式（默认 `json`） |

---

## 7. 项目代码结构导航

### 7.1 源码目录（`src/`）

| 文件 | 核心职责 |
| :--- | :--- |
| `src/index.ts` | MCP Server 启动入口（`StdioServerTransport`）与 `SIGINT`/`SIGTERM` 优雅关闭 |
| `src/server.ts` | 注册 10 个 MCP Tools、参数 Zod 校验与 `SERVER_INSTRUCTIONS` |
| `src/bridge-manager.ts` | 核心协调器：会话元数据缓存、传输路由、`exclusive_desktop` FIFO 锁、归档清理与监听生命周期管理 |
| `src/codex-app-server.ts` | `codex app-server --stdio` JSON-RPC 建槽与 `thread/archive` / `thread/unarchive` 归档客户端 |
| `src/codex-exec-bridge.ts` | `codex exec` / `codex exec resume --json` 独立进程驱动与子进程树清理 |
| `src/codex-queue.ts` | `codex queue --resume` 封装及唤醒失败告警（`resumeWarning`）检测 |
| `src/codex-binary.ts` | 跨平台 `codex` CLI 定位（Windows `where.exe` + 解析 `codex.js` 绕开 shell 包装层）与进程树强杀 |
| `src/rollout-watcher.ts` | 基于 `fs.watch` 的增量文件监听器（支持新分片自动切换与旧回合滞后事件过滤） |
| `src/rollout-parser.ts` | Rollout JSONL 单行解析器（提取 `task_started` / `task_complete` / `turn_aborted` / `token_count`） |
| `src/session-locator.ts` | 扫描 `$CODEX_HOME/sessions`、读取 `session_index.jsonl`、反查 `git worktree` 与 `.codex-global-state.json` |
| `src/config.ts` | 加载并校验全部 `CODEX_*` 环境变量 |
| `src/types.ts` | 公共 TypeScript 类型定义（`DispatchTransport`、`DesktopLockState`、`ArchiveSessionResult`、`WatchCompletionResult` 等） |
| `src/cli-watch.ts` | `codex-session-watch` 独立命令行桥接入口 |

### 7.2 测试目录（`tests/`）
- `tests/bridge-manager.test.ts`：单会话、多会话防覆写、`resumeWarning` 自愈、`exclusive_desktop` FIFO 锁与归档生命周期清理测试
- `tests/codex-app-server.test.ts`：桌面可见建槽、`projectCwd` / `writableRoots`、`git worktree` 反查与 `thread/archive` 重试测试
- `tests/codex-queue.test.ts`：`resumeWarning` 正则匹配测试
- `tests/mcp-e2e.test.ts`：Stdio MCP 全链路端到端测试（10 个工具 + schema + `codex-session-watch` CLI）
- `tests/rollout-parser.test.ts` & `tests/rollout-watcher.test.ts`：JSONL 解析、跨分片切换与旧回合过滤测试

---

## 8. 常见问题与排错（FAQ）

1. **`transport="queue"` 报 `registered Core launch requires an installed app` 或 `app runtime provisioning service is unavailable`**
   - **原因**：`codex queue --resume` 投递到了后台独立的 `app-server-daemon`（非 MSIX 桌面应用进程），导致命令执行和 `node_repl` 受限。
   - **解决**：使用 `transport="exec_resume"`，或在 `mcp_config.json` 中设置 `CODEX_MCP_DEFAULT_TRANSPORT="exec_resume"`。

2. **报非 Git 仓库校验失败**
   - **解决**：在 `codex_create_session`、`codex_ask`、`codex_queue_send` 中传入 `skip_git_repo_check: true`。

3. **`exec_resume` 下报 `Browsers: Error: The browser access host is unavailable`**
   - **原因**：`exec_resume` 独立进程不包含 Codex Desktop 内置浏览器的访问管道（`BROWSER_USE_ACCESS_*`）。
   - **解决**：不要调用内置浏览器，在任务指令中要求 Codex 使用外部浏览器（如本机 Chrome CDP `127.0.0.1:9222` / `cdp-desktop` 或 Playwright）。

4. **长任务超过 45 秒返回 `status: "watching"` 是否失败了？**
   - **不是失败**：这是为避免 MCP 客户端 60 秒调用超时设置的默认等待窗口（`CODEX_MCP_WAIT_WINDOW_SEC`）。后台 `fs.watch` 与任务进程仍在运行，直接调用 `codex_wait_reply(watch_id="<watch_id>")` 接力等待即可。

5. **修改或升级 MCP 代码后新参数不生效**
   - **解决**：先运行 `pnpm run build` 更新 `dist/`，再重启 Antigravity 或重载 `codex-dispatch` MCP Server。

---

## 9. 版本演进记录

| 版本 | 核心变更 |
| :--- | :--- |
| `v0.1.0` | 初始版本，面向 Codex CLI 异步派单 |
| `v0.2.0` | 重构为 `codex queue --thread --resume` + 原生 `fs.watch` 监听 `rollout-*.jsonl` |
| `v0.3.0` | 增加 `codex_bind` 与 `codex_ask` 极简封装 |
| `v0.4.0` | 引入 `transport="auto"` 告警自愈、`exec_resume` 独立并发驱动与 `codex_create_session` |
| `v0.5.0` | `codex_create_session` 改为 `codex app-server --stdio`（`source=vscode`），实现桌面侧边栏可见与标题显示 |
| `v0.6.0` | 新增 `project_cwd` 与 `writable_roots`，支持独立 `git worktree` 归入 Desktop 项目分组 |
| `v0.6.1` | 新增 `auto_detect_project_cwd`，自动通过 `git worktree` 主仓库反查匹配 `.codex-global-state.json` 项目 |
| `v0.7.0` | 确立静默协作主力架构：新增 `exclusive_desktop` FIFO 桌面独占锁、透出锁队列状态、完善外部浏览器与 Computer Use 分工规范 |
| `v0.8.0` | 新增 `codex_archive_session`（`thread/archive` / `thread/unarchive` JSON-RPC + 自动清理本地监听 + Windows 瞬态锁重试），补齐双侧自动归档收口 |
| `v0.8.1` | 建槽改用官方 `app-server` `project/list` RPC 自动归组（100% 零 SQLite 接触，旧版 CLI 回退 JSON）；`codex_create_session` 强制填写任务概要 `name`、中文默认握手句及未命名会话首次派单自动补命名；补齐 `CODEX_HOME` 透传、256KB 超大 `session_meta` 解析、macOS 符号链接路径归一化及防误导 worktree 提示 |
