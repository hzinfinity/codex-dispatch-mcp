/**
 * 派单传输通道策略：
 * - auto：桌面/外部已有会话优先走 codex queue，若检测到 --resume 唤醒失败告警则自动切到 exec_resume；由 codex_create_session 创建的会话默认走 exec_resume
 * - queue：强制使用 codex queue --thread ... --resume
 * - exec_resume：强制使用 codex exec resume 独立进程驱动
 */
export type DispatchTransport = 'auto' | 'queue' | 'exec_resume';

/**
 * 沙箱权限策略
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/**
 * 桥接服务全局配置
 */
export interface BridgeConfig {
  /** Codex 数据根目录（默认 ~/.codex） */
  codexHome: string;
  /** Rollout JSONL 会话目录（默认 ~/.codex/sessions） */
  sessionsDir: string;
  /** 可选自定义 codex 可执行文件或脚本路径 */
  codexBin?: string;
  /** 默认监听等待超时时间（秒） */
  defaultTimeoutSec: number;
  /** 单次 MCP 工具调用的安全等待窗口（秒），避免触发客户端 60 秒超时 */
  defaultWaitWindowSec: number;
  /** 调用 codex queue 时是否默认附带 --resume */
  defaultResume: boolean;
  /** 默认派单传输策略 */
  defaultTransport: DispatchTransport;
  /** 当工作目录未命中任何桌面项目时可选回退的默认 Desktop 项目根目录 */
  defaultProjectCwd?: string;
}

/**
 * 本地会话 rollout 文件信息
 */
export interface SessionRolloutInfo {
  threadId: string;
  /** 可选会话标题（来自 session_index.jsonl） */
  name?: string;
  /** 当前最新活跃分片的完整路径 */
  rolloutFile: string;
  /** 同一 threadId 下的分片文件数量 */
  segmentCount: number;
  sizeBytes: number;
  mtimeMs: number;
  updatedAt: string;
  createdAt?: string;
  cwd?: string;
}

/**
 * Rollout JSONL 中的 token 用量统计
 */
export interface RolloutTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

/**
 * Rollout 精简事件摘要
 */
export interface RolloutEventSummary {
  timestamp: string;
  type: string;
  summary: string;
  turnId?: string;
}

/**
 * 解析单行 rollout JSONL 得到的统一结构
 */
export interface ParsedRolloutEvent {
  rawType: string;
  eventKind:
    | 'session_meta'
    | 'task_started'
    | 'task_complete'
    | 'turn_aborted'
    | 'token_count'
    | 'item_completed'
    | 'user_message'
    | 'assistant_message'
    | 'other';
  threadId?: string;
  cwd?: string;
  turnId?: string;
  rootTurnId?: string;
  lastAgentMessage?: string;
  assistantMessageCandidate?: string;
  abortReason?: string;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  tokenUsage?: RolloutTokenUsage;
  summary: RolloutEventSummary;
}

/**
 * `codex queue` 发送指令参数
 */
export interface QueueSendOptions {
  threadId: string;
  message: string;
  resume?: boolean;
  cwd?: string;
  profile?: string;
  configOverrides?: string[];
  remote?: string;
  remoteAuthTokenEnv?: string;
}

/**
 * `codex queue` 调用结果
 */
export interface QueueSendResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  commandSummary: string;
  /** 检测到 --resume 唤醒失败告警但 CLI 仍返回退出码 0 时的警告文本 */
  resumeWarning?: string;
}

/**
 * 创建全新持久化 Codex 会话的入参
 */
export interface CreateSessionOptions {
  cwd: string;
  /** 可选：Codex Desktop 左侧已添加的项目根目录，传入后将作为 thread/start.cwd 使会话直接归入该项目分组 */
  projectCwd?: string;
  /** 未显式传入 projectCwd 时，是否自动通过 git worktree 主仓库反查 Desktop 已有项目分组（默认 true） */
  autoDetectProjectCwd?: boolean;
  /** 可选：额外授权可写的目录路径列表 */
  writableRoots?: string[];
  /** 可选会话标题，将显示在 Codex Desktop 侧边栏 */
  name?: string;
  /** 是否通过官方 app-server 以 source=vscode 创建使其在 Codex Desktop 可见（默认 true） */
  desktopVisible?: boolean;
  initPrompt?: string;
  sandbox?: SandboxMode;
  model?: string;
  profile?: string;
  skipGitRepoCheck?: boolean;
  configOverrides?: string[];
  timeoutSec?: number;
  bind?: boolean;
}

/**
 * 创建新会话的返回结果
 */
export interface CreateSessionResult {
  threadId: string;
  name?: string;
  cwd: string;
  projectCwd?: string;
  projectCwdAutoDetected?: boolean;
  writableRoots?: string[];
  rolloutFile: string;
  initialReply?: string;
  source: 'vscode' | 'exec';
  desktopVisible: boolean;
  desktopVisibilityHint?: string;
  preferredTransport: 'exec_resume';
  bound: boolean;
}

/**
 * 启动 `codex exec resume` 进程驱动的参数
 */
export interface ExecResumeOptions {
  threadId: string;
  message: string;
  cwd?: string;
  writableRoots?: string[];
  model?: string;
  skipGitRepoCheck?: boolean;
  configOverrides?: string[];
  remote?: string;
  remoteAuthTokenEnv?: string;
}

/**
 * `codex exec resume` 子进程控柄
 */
export interface ExecResumeHandle {
  pid?: number;
  completion: Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    lastMessage?: string;
  }>;
  cancel: () => Promise<void>;
}

/**
 * 物理桌面键鼠独占锁状态
 */
export type DesktopLockState = 'none' | 'queued' | 'held' | 'released';

/**
 * 文件监听状态
 */
export type WatchStatus = 'watching' | 'completed' | 'aborted' | 'timeout' | 'cancelled' | 'error';

/**
 * 原生文件监听结束或当前快照的回传结果
 */
export interface WatchCompletionResult {
  watchId?: string;
  threadId: string;
  status: WatchStatus;
  /** 实际使用的派单传输通道 */
  transportUsed?: 'queue' | 'exec_resume';
  /** 若 codex queue --resume 曾产生唤醒失败告警，透出以便诊断 */
  resumeWarning?: string;
  /** 是否启用物理桌面键鼠独占锁 */
  exclusiveDesktop?: boolean;
  /** 物理桌面键鼠独占锁状态 */
  desktopLockState?: DesktopLockState;
  turnId?: string;
  rootTurnId?: string;
  lastAgentMessage?: string;
  abortReason?: string;
  error?: string;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  tokenUsage?: RolloutTokenUsage;
  rolloutFile: string;
  startOffset: number;
  endOffset: number;
  eventCount: number;
  recentEvents: RolloutEventSummary[];
  /** 单次等待窗口到期（后台原生监听仍在继续） */
  timedOutWaitWindow?: boolean;
  /** 给调用方的下一步操作建议 */
  nextAction?: string;
}

/**
 * 启动原生 rollout 监听器的入参
 */
export interface RolloutWatchOptions {
  sessionsDir: string;
  threadId: string;
  filePath: string;
  startOffset: number;
  /** 派发新消息时设为 true，跳过发送前旧回合的滞后 task_complete */
  requireNewTurn: boolean;
  timeoutSec: number;
  signal?: AbortSignal;
  onEvent?: (event: ParsedRolloutEvent) => void;
}

/**
 * 归档或取消归档 Codex 会话的入参
 */
export interface ArchiveSessionOptions {
  threadId?: string;
  /** 设为 true 时调用 thread/unarchive 取消归档恢复会话（默认 false） */
  unarchive?: boolean;
  /** JSON-RPC 归档超时秒数（默认 30 秒） */
  timeoutSec?: number;
  /** 可选 -c key=value 配置覆盖项 */
  configOverrides?: string[];
}

/**
 * 归档或取消归档 Codex 会话的返回结果
 */
export interface ArchiveSessionResult {
  threadId: string;
  action: 'archive' | 'unarchive';
  archived: boolean;
  cancelledWatchIds: string[];
  unboundDefault: boolean;
  attempts: number;
  rolloutFile?: string;
  hint?: string;
}
