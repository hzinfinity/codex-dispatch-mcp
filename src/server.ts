import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SessionBridgeManager } from './bridge-manager.js';

const SandboxEnum = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
const TransportEnum = z.enum(['auto', 'queue', 'exec_resume']);
const WatchStatusEnum = z.enum(['watching', 'completed', 'aborted', 'timeout', 'cancelled', 'error']);

const SERVER_INSTRUCTIONS = `使用本 MCP 与 Codex 会话协同开发（同时支持「单会话精简协作」、「多分支 1:1:1 真并发编排」与「静默 Computer Use / 外部浏览器协同」）：

一、常规开发与单会话协作（默认首选，严禁无故创建额外 worktree / *-wt 目录）：
1. 收到用户给的 Codex Thread UUID 后，调用 codex_bind(thread_id) 绑定默认会话，后续派单可省去 thread_id。
2. 如需在当前项目新建会话且无需多分支同时修改文件，直接传项目根目录调用 codex_create_session(cwd=<当前项目根>, name="<简洁任务概要>")，不要额外创建 git worktree 或 *-wt 目录；name 为必填项，请填写可读的任务概要（如 "排查游戏内存占用"）以便在 Codex Desktop 侧边栏区分。
3. 每次派发清晰子任务调用 codex_ask，并在指令末尾要求 Codex 总结改动文件、验证结果与风险点。
4. 长任务续航：若 codex_ask / codex_wait_reply 返回 status="watching"，代表后台原生 fs.watch 仍在运行，直接用返回的 watch_id 再次调用 codex_wait_reply 接力续等，严禁自行轮询或 sleep。

二、多分支真并发编排（仅在确需多路并行改代码避免工作区冲突时创建 worktree）：
1. 为独立 git worktree 建干净新会话时，调用 codex_create_session(cwd=<worktree>, project_cwd=<主仓库根，可省略自动反查>, name="DEV: <任务概要或分支名>")：
   - 必须保持 desktop_visible=true（默认值），严禁传 desktop_visible=false 或私自降级执行 codex exec，否则会话为 source=exec，在 Codex Desktop 中将完全不可见；
   - 默认自动通过 git worktree 反查主仓库，并优先调用官方 app-server project/list RPC 匹配 Codex Desktop 已注册项目分组（旧版 CLI 回退只读 .codex-global-state.json，全程零 SQLite 接触），自动为 worktree 授权可写，切勿把临时 *-wt 目录添加为新项目。
2. 多路扇出时每次显式传入各自的 thread_id 与 cwd 调用 codex_queue_send（已绑定 defaultThreadId 不会被覆盖），立刻取回各路 watch_id；若对桌面已有会话使用 transport="auto"，遇到 --resume 唤醒失败告警也会自动切到 exec_resume，绝不静默假成功。
3. 多路扇入时使用 codex_watch_list 一眼盘点全部并发任务状态，并用 codex_wait_reply(watch_id) 接力回收结果与独立验收。

三、静默 Computer Use 与外部浏览器协作：
1. 为实现完全静默协作（不抢窗口焦点），推荐在配置中设置 CODEX_MCP_DEFAULT_TRANSPORT=exec_resume，避免落入缺少桌面运行时环境的后台 daemon。
2. 当任务需要操作物理桌面鼠标/键盘（Computer Use）时，在 codex_ask / codex_queue_send 中传入 exclusive_desktop=true，MCP 将自动按 FIFO 串行排队防冲突；普通编码与外部浏览器任务保持 false 并发运行。
3. 浏览器类任务请在指令中引导 Codex 使用外部浏览器（如本机 Chrome CDP / cdp-desktop / Playwright / agent-browser），不要依赖桌面客户端内置浏览器。

四、双侧自动归档收口：
1. 协同任务全部完成且已验收后，由主控调用 codex_archive_session(thread_id) 通过官方 app-server thread/archive 接口归档 Codex 会话（会自动释放本地监听与子进程句柄，不触碰 SQLite）。
2. 严禁让 Codex 在自身仍在执行的回合内归档自己；配合 Antigravity 的 ConversationService/UpdateConversation({"archived": true}) 即可完成双侧自动归档。`;

/**
 * 统一格式化 MCP 文本返回载荷
 */
function jsonTextResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 构建并注册基于 codex queue + codex exec resume + 原生 fs.watch 的全量 MCP Tools
 */
export function createCodexMcpServer(manager: SessionBridgeManager): McpServer {
  const server = new McpServer(
    {
      name: 'codex-dispatch-mcp',
      version: '0.8.0',
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  server.registerTool(
    'codex_create_session',
    {
      title: '创建 Codex Desktop 可见的持久化会话',
      description:
        '在指定工作目录创建全新的持久化 Codex 会话并返回 thread_id、rolloutFile 与桌面可见性提示。单线开发请直接传项目根目录（无需创建额外 worktree）；多分支并行改代码传入独立 git worktree 时，默认保持 desktop_visible=true（source=vscode，切勿改为 false 导致在 Codex Desktop 隐身），并通过 project_cwd 或默认 auto_detect_project_cwd 自动归入主仓库对应的 Desktop 项目分组并授权 worktree 可写。',
      inputSchema: {
        cwd: z.string().min(1).describe('实际施工的工作目录（单线开发直接传项目根目录；多分支并发时传独立 git worktree 路径）'),
        project_cwd: z
          .string()
          .optional()
          .describe('可选：Codex Desktop 左侧已添加的主项目根目录；不传时默认自动通过 git worktree 主仓库反查匹配'),
        auto_detect_project_cwd: z
          .boolean()
          .optional()
          .default(true)
          .describe('未传 project_cwd 时是否自动从 git worktree 反查 Desktop 项目根（默认 true）'),
        writable_roots: z.array(z.string()).optional().describe('可选：额外授权可写的目录路径列表'),
        name: z
          .string()
          .trim()
          .min(1)
          .describe(
            '必填：会话标题（简洁的任务概要或分支名，如 "排查游戏内存增长" / "DEV: dev_opt_ops_hygiene"），将直接显示在 Codex Desktop 侧边栏，避免显示默认初始化提示',
          ),
        desktop_visible: z
          .boolean()
          .optional()
          .default(true)
          .describe('是否通过官方 app-server 以 source=vscode 创建使其在 Codex Desktop 可见（默认 true；设为 false 会以 source=exec 创建并在 Desktop 侧边栏隐藏）'),
        init_prompt: z.string().optional().describe('可选初始化提示词（默认发送简短握手消息）'),
        sandbox: SandboxEnum.optional().describe('沙箱权限策略：read-only / workspace-write / danger-full-access'),
        model: z.string().optional().describe('可选指定模型名称'),
        profile: z.string().optional().describe('可选 Codex 配置 profile（仅 desktop_visible=false 时生效）'),
        skip_git_repo_check: z.boolean().optional().describe('非 Git 目录时是否跳过检查'),
        config_overrides: z.array(z.string()).optional().describe('可选 -c key=value 配置覆盖项'),
        timeout_sec: z.number().int().positive().max(600).optional().describe('初始化握手超时秒数（默认 90 秒）'),
        bind: z.boolean().optional().default(false).describe('是否顺便绑定为默认会话（多并发场景请保持 false）'),
      },
    },
    async (args) => {
      try {
        const result = await manager.createSession({
          cwd: args.cwd,
          projectCwd: args.project_cwd,
          autoDetectProjectCwd: args.auto_detect_project_cwd,
          writableRoots: args.writable_roots,
          name: args.name,
          desktopVisible: args.desktop_visible,
          initPrompt: args.init_prompt,
          sandbox: args.sandbox,
          model: args.model,
          profile: args.profile,
          skipGitRepoCheck: args.skip_git_repo_check,
          configOverrides: args.config_overrides,
          timeoutSec: args.timeout_sec,
          bind: args.bind,
        });
        return jsonTextResult(result);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_bind',
    {
      title: '绑定或清除默认 Codex 会话',
      description:
        '绑定、查看或清除当前默认的 Codex 会话 Thread ID。绑定后单会话调用可省略 thread_id；多路并发时显式传入其他 thread_id 不会覆盖已绑定的默认会话。',
      inputSchema: {
        thread_id: z.string().optional().describe('要绑定的 Codex 会话 Thread ID（UUID）；不传则查询当前绑定状态'),
        clear: z.boolean().optional().default(false).describe('设为 true 时清除当前默认绑定'),
      },
    },
    async (args) => {
      try {
        const result = manager.bindSession(args.thread_id, { clear: args.clear });
        return jsonTextResult(result);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_sessions',
    {
      title: '列出本机 Codex 会话',
      description:
        '直接扫描本地 $CODEX_HOME/sessions 目录下的 rollout JSONL 文件（不读写 SQLite），按最近活跃时间列出已有 Codex 会话的 thread_id、工作目录 cwd 与最新分片路径。',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().default(20).describe('返回的最大会话条数'),
        thread_id_prefix: z.string().optional().describe('可选按 Thread ID 前缀筛选'),
      },
    },
    async (args) => {
      try {
        const result = manager.listSessions({
          limit: args.limit,
          threadIdPrefix: args.thread_id_prefix,
        });
        return jsonTextResult(result);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_ask',
    {
      title: '向 Codex 会话派单并等待回传',
      description:
        '向目标 Codex 会话派单并通过原生 fs.watch 零轮询监听 rollout JSONL。支持 auto（自动探测 daemon 并在唤醒失败时无感切到 exec_resume）/ queue / exec_resume 三种通道；长任务超过 wait_window_sec 会返回 status="watching" + watch_id 供接力续等。',
      inputSchema: {
        thread_id: z.string().optional().describe('目标 Codex 会话 Thread ID（已用 codex_bind 绑定后可省略）'),
        message: z.string().min(1).describe('要投递给该会话的指令或问题'),
        transport: TransportEnum.optional().describe('传输策略：auto（默认）/ queue / exec_resume'),
        strict_resume: z
          .boolean()
          .optional()
          .describe('走 queue 时若出现 --resume 唤醒失败告警，是否直接报错拦截（默认 false）'),
        fallback_on_resume_warning: z
          .boolean()
          .optional()
          .describe('transport=auto 且检测到 --resume 告警时是否自动切为 exec_resume（默认 true）'),
        resume: z.boolean().optional().describe('走 queue 时是否附带 --resume（默认 true）'),
        cwd: z.string().optional().describe('目标工作目录（未传时自动沿用该会话记录的 cwd）'),
        writable_roots: z.array(z.string()).optional().describe('可选：额外授权可写的目录路径列表'),
        model: z.string().optional().describe('可选指定模型名称'),
        profile: z.string().optional().describe('可选 Codex 配置 profile'),
        skip_git_repo_check: z.boolean().optional().describe('非 Git 目录时是否跳过检查'),
        config_overrides: z.array(z.string()).optional().describe('可选 -c key=value 配置覆盖项'),
        remote: z.string().optional().describe('可选远端 app server 地址'),
        remote_auth_token_env: z.string().optional().describe('可选远端鉴权 token 环境变量名'),
        timeout_sec: z.number().int().positive().max(7200).optional().describe('后台原生文件监听总超时秒数（默认 900）'),
        wait_window_sec: z
          .number()
          .int()
          .min(0)
          .max(300)
          .optional()
          .describe('本次调用阻塞等待窗口（秒，默认 45 秒；0 表示直等到任务结束或总超时）'),
        exclusive_desktop: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            '是否申请物理桌面键鼠独占锁（默认 false）。当任务需要通过 Computer Use 操控桌面鼠标/键盘时设为 true，MCP 将自动按 FIFO 队列串行调度防冲突；普通编码或外部浏览器任务保持 false 并发运行',
          ),
      },
    },
    async (args) => {
      try {
        const result = await manager.ask({
          threadId: args.thread_id,
          message: args.message,
          transport: args.transport,
          strictResume: args.strict_resume,
          fallbackOnResumeWarning: args.fallback_on_resume_warning,
          resume: args.resume,
          cwd: args.cwd,
          writableRoots: args.writable_roots,
          model: args.model,
          profile: args.profile,
          skipGitRepoCheck: args.skip_git_repo_check,
          configOverrides: args.config_overrides,
          remote: args.remote,
          remoteAuthTokenEnv: args.remote_auth_token_env,
          timeoutSec: args.timeout_sec,
          waitWindowSec: args.wait_window_sec,
          exclusiveDesktop: args.exclusive_desktop,
        });
        // 注意：status === 'watching' 表示长任务在后台继续监听，绝不能标为 isError
        const isError = result.status === 'error' || result.status === 'timeout';
        return jsonTextResult(result, isError);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_queue_send',
    {
      title: '异步向 Codex 会话投递指令（适合并发扇出）',
      description:
        '先记录目标 rollout JSONL 当前偏移并挂起原生 fs.watch，再通过 queue 或 exec_resume 驱动目标会话执行并立即返回 watch_id。多路并发时请显式传入各自的 thread_id 与 cwd（不会覆盖已绑定的 defaultThreadId）。',
      inputSchema: {
        thread_id: z.string().optional().describe('目标 Codex 会话 Thread ID（并发场景请显式传参）'),
        message: z.string().min(1).describe('要投递给该会话的指令或问题'),
        transport: TransportEnum.optional().describe('传输策略：auto（默认）/ queue / exec_resume'),
        strict_resume: z.boolean().optional().describe('走 queue 时若 --resume 告警是否直接报错拦截'),
        fallback_on_resume_warning: z
          .boolean()
          .optional()
          .describe('transport=auto 且检测到 --resume 告警时是否自动切为 exec_resume（默认 true）'),
        resume: z.boolean().optional().describe('走 queue 时是否附带 --resume（默认 true）'),
        cwd: z.string().optional().describe('目标工作目录（未传时自动沿用该会话记录的 cwd）'),
        writable_roots: z.array(z.string()).optional().describe('可选：额外授权可写的目录路径列表'),
        model: z.string().optional().describe('可选指定模型名称'),
        profile: z.string().optional().describe('可选 Codex 配置 profile'),
        skip_git_repo_check: z.boolean().optional().describe('非 Git 目录时是否跳过检查'),
        config_overrides: z.array(z.string()).optional().describe('可选 -c key=value 配置覆盖项'),
        remote: z.string().optional().describe('可选远端 app server 地址'),
        remote_auth_token_env: z.string().optional().describe('可选远端鉴权 token 环境变量名'),
        timeout_sec: z.number().int().positive().max(7200).optional().describe('后台文件监听总超时秒数'),
        exclusive_desktop: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            '是否申请物理桌面键鼠独占锁（默认 false）。当任务需要通过 Computer Use 操控桌面鼠标/键盘时设为 true，MCP 将自动按 FIFO 队列串行调度防冲突；普通编码或外部浏览器任务保持 false 并发运行',
          ),
      },
    },
    async (args) => {
      try {
        const output = await manager.sendAndWatch({
          threadId: args.thread_id,
          message: args.message,
          transport: args.transport,
          strictResume: args.strict_resume,
          fallbackOnResumeWarning: args.fallback_on_resume_warning,
          resume: args.resume,
          cwd: args.cwd,
          writableRoots: args.writable_roots,
          model: args.model,
          profile: args.profile,
          skipGitRepoCheck: args.skip_git_repo_check,
          configOverrides: args.config_overrides,
          remote: args.remote,
          remoteAuthTokenEnv: args.remote_auth_token_env,
          timeoutSec: args.timeout_sec,
          exclusiveDesktop: args.exclusive_desktop,
        });
        return jsonTextResult(output);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_wait_reply',
    {
      title: '等待 rollout 原生事件回传结果',
      description:
        '等待指定 watch_id（或当前绑定的 thread_id）通过原生 fs.watch 捕获到 rollout JSONL 的 task_complete / turn_aborted 事件并返回完整回复内容（零轮询、零 sleep）。若超过单次等待窗口会返回 status="watching"，可继续用同一 watch_id 接力调用。',
      inputSchema: {
        watch_id: z.string().optional().describe('codex_queue_send 或 codex_ask 返回的 watch_id'),
        thread_id: z.string().optional().describe('未传 watch_id 时，可传入 thread_id（或使用已绑定的默认会话）直接监听当前回合'),
        from_offset: z.number().int().nonnegative().optional().describe('按 thread_id 监听时的起始字节偏移'),
        timeout_sec: z.number().int().positive().max(7200).optional().describe('后台监听总超时秒数'),
        wait_window_sec: z.number().int().min(0).max(300).optional().describe('本次调用阻塞等待窗口（秒，默认 45 秒；0 表示直等到结束）'),
      },
    },
    async (args) => {
      try {
        const result = await manager.waitReply({
          watchId: args.watch_id,
          threadId: args.thread_id,
          fromOffset: args.from_offset,
          timeoutSec: args.timeout_sec,
          waitWindowSec: args.wait_window_sec,
        });
        const isError = result.status === 'error' || result.status === 'timeout';
        return jsonTextResult(result, isError);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_watch_list',
    {
      title: '列出所有并发监听任务状态',
      description:
        '查看当前 MCP 实例中所有活跃与历史监听任务（watch_id、thread_id、cwd、传输通道、桌面独占锁状态、状态、事件数），用于多路并发总控盘点。',
      inputSchema: {
        status: WatchStatusEnum.optional().describe('可选按状态筛选：watching / completed / aborted / timeout / cancelled / error'),
        limit: z.number().int().min(1).max(200).optional().default(30).describe('返回的最大任务条数'),
      },
    },
    async (args) => {
      try {
        const list = manager.listWatches({
          status: args.status,
          limit: args.limit,
        });
        return jsonTextResult(list);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_watch_status',
    {
      title: '查询文件监听状态与实时进度',
      description: '查询指定 watch_id 的当前状态、传输通道、桌面独占锁状态、已捕获的 rollout 事件摘要与 token 用量。',
      inputSchema: {
        watch_id: z.string().min(1).describe('codex_queue_send 或 codex_ask 返回的 watch_id'),
        tail_events: z.number().int().min(0).max(30).optional().default(10).describe('返回的最近事件条数'),
      },
    },
    async (args) => {
      try {
        const view = manager.getWatchStatus(args.watch_id, args.tail_events);
        return jsonTextResult(view);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_watch_cancel',
    {
      title: '取消文件监听与子进程',
      description: '取消指定 watch_id 的原生文件监听并释放系统句柄（若使用 exec_resume 驱动则会同时清理子进程树），不影响保留原 Codex 会话。',
      inputSchema: {
        watch_id: z.string().min(1).describe('要取消的 watch_id'),
      },
    },
    async (args) => {
      try {
        const outcome = await manager.cancelWatch(args.watch_id);
        return jsonTextResult(outcome);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.registerTool(
    'codex_archive_session',
    {
      title: '归档或恢复 Codex 会话',
      description:
        '通过官方 codex app-server --stdio 的 thread/archive / thread/unarchive JSON-RPC 归档或恢复指定 Codex 会话（不触碰 SQLite）。归档前会自动取消该会话在本 MCP 内的活跃监听与子进程并解绑默认会话，可配合 Antigravity ConversationService 实现双侧自动归档。',
      inputSchema: {
        thread_id: z.string().optional().describe('目标 Codex 会话 Thread ID（已绑定默认会话时可省略）'),
        unarchive: z
          .boolean()
          .optional()
          .default(false)
          .describe('设为 true 时调用 thread/unarchive 取消归档恢复会话（默认 false）'),
        timeout_sec: z.number().int().positive().max(300).optional().describe('归档 JSON-RPC 超时秒数（默认 30 秒）'),
        config_overrides: z.array(z.string()).optional().describe('可选 -c key=value 配置覆盖项'),
      },
    },
    async (args) => {
      try {
        const result = await manager.archiveSession({
          threadId: args.thread_id,
          unarchive: args.unarchive,
          timeoutSec: args.timeout_sec,
          configOverrides: args.config_overrides,
        });
        return jsonTextResult(result);
      } catch (err) {
        return jsonTextResult({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  return server;
}
