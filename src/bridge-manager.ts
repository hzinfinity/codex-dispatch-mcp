import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  archiveCodexSession,
  createDesktopVisibleSession,
  deriveSessionTitle,
  setCodexThreadName,
} from './codex-app-server.js';
import { createCodexSession, startExecResume } from './codex-exec-bridge.js';
import { enqueueCodexMessage } from './codex-queue.js';
import { watchRolloutCompletion } from './rollout-watcher.js';
import { listSessions, locateRolloutFile } from './session-locator.js';
import type {
  ArchiveSessionOptions,
  ArchiveSessionResult,
  BridgeConfig,
  CreateSessionOptions,
  CreateSessionResult,
  DesktopLockState,
  DispatchTransport,
  ExecResumeHandle,
  ExecResumeOptions,
  ParsedRolloutEvent,
  QueueSendOptions,
  QueueSendResult,
  RolloutEventSummary,
  RolloutTokenUsage,
  RolloutWatchOptions,
  SessionRolloutInfo,
  WatchCompletionResult,
  WatchStatus,
} from './types.js';

const MAX_RECENT_EVENTS = 30;
const TERMINAL_STATUSES: ReadonlySet<WatchStatus> = new Set([
  'completed',
  'aborted',
  'timeout',
  'cancelled',
  'error',
]);

export type QueueSenderFn = (options: QueueSendOptions, customCodexBin?: string) => Promise<QueueSendResult>;
export type RolloutWatcherFn = (options: RolloutWatchOptions) => Promise<WatchCompletionResult>;
export type SessionCreatorFn = (
  options: CreateSessionOptions,
  sessionsDir: string,
  customCodexBin?: string,
) => Promise<CreateSessionResult>;
export type ExecResumeStarterFn = (options: ExecResumeOptions, customCodexBin?: string) => ExecResumeHandle;
export type SessionArchiverFn = (
  options: { threadId: string; unarchive?: boolean; timeoutSec?: number; configOverrides?: string[] },
  codexHome: string,
  customCodexBin?: string,
) => Promise<{
  threadId: string;
  action: 'archive' | 'unarchive';
  archived: boolean;
  attempts: number;
  rolloutFile?: string;
}>;
export type ThreadNamerFn = (threadId: string, name: string, cwd?: string) => Promise<void>;

interface SessionRuntimeMeta {
  preferredTransport?: 'queue' | 'exec_resume';
  cwd?: string;
  writableRoots?: string[];
  /** 标记由本 MCP 创建但尚未命名的会话，待首条真实任务派发时自动补设标题 */
  autoNamePending?: boolean;
}

/**
 * 内存中的单次监听会话条目
 */
interface WatchEntry {
  watchId: string;
  threadId: string;
  cwd?: string;
  rolloutFile: string;
  startOffset: number;
  latestOffset: number;
  status: WatchStatus;
  transportUsed: 'queue' | 'exec_resume';
  resumeWarning?: string;
  exclusiveDesktop: boolean;
  desktopLockState: DesktopLockState;
  cancelQueued?: () => void;
  createdAt: string;
  finishedAt?: string;
  abortController: AbortController;
  execHandle?: ExecResumeHandle;
  execFallbackError?: string;
  execFallbackMessage?: string;
  promise: Promise<WatchCompletionResult>;
  result?: WatchCompletionResult;
  eventCount: number;
  recentEvents: RolloutEventSummary[];
  tokenUsage?: RolloutTokenUsage;
  queueOutput?: string;
}

/**
 * 桌面独占锁队列等待项
 */
interface DesktopLockQueueItem {
  watchId: string;
  entry: WatchEntry;
  start: () => void;
  cancel: () => void;
}

/**
 * 派单并启动监听的入参（已绑定默认会话时 threadId 可省略）
 */
export interface SendAndWatchInput {
  threadId?: string;
  message: string;
  resume?: boolean;
  cwd?: string;
  writableRoots?: string[];
  model?: string;
  profile?: string;
  skipGitRepoCheck?: boolean;
  configOverrides?: string[];
  remote?: string;
  remoteAuthTokenEnv?: string;
  timeoutSec?: number;
  /** 单次调用等待窗口秒数：undefined 使用配置默认值，0 表示一直等到本次任务结束 */
  waitWindowSec?: number;
  /** 派单传输策略：auto / queue / exec_resume */
  transport?: DispatchTransport;
  /** 当 queue 出现 --resume 唤醒失败告警时是否直接视为失败（默认 false） */
  strictResume?: boolean;
  /** 当 transport=auto 且检测到 --resume 告警时是否自动切为 exec_resume 驱动（默认 true） */
  fallbackOnResumeWarning?: boolean;
  /** 是否申请物理桌面键鼠独占锁（默认 false；设为 true 时按 FIFO 串行排队防冲突） */
  exclusiveDesktop?: boolean;
}

/**
 * 异步派单返回信息
 */
export interface SendAndWatchOutput {
  watchId: string;
  threadId: string;
  cwd?: string;
  status: WatchStatus;
  transportUsed: 'queue' | 'exec_resume';
  resumeWarning?: string;
  exclusiveDesktop?: boolean;
  desktopLockState?: DesktopLockState;
  desktopQueuePosition?: number;
  rolloutFile: string;
  startOffset: number;
  queueOutput?: string;
}

/**
 * 监听状态查询视图
 */
export interface WatchStatusView {
  watchId: string;
  threadId: string;
  cwd?: string;
  status: WatchStatus;
  transportUsed: 'queue' | 'exec_resume';
  resumeWarning?: string;
  exclusiveDesktop?: boolean;
  desktopLockState?: DesktopLockState;
  completed: boolean;
  createdAt: string;
  finishedAt?: string;
  rolloutFile: string;
  startOffset: number;
  latestOffset: number;
  eventCount: number;
  recentEvents: RolloutEventSummary[];
  tokenUsage?: RolloutTokenUsage;
  result?: WatchCompletionResult;
}

/**
 * 会话绑定结果
 */
export interface BindSessionResult {
  bound: boolean;
  defaultThreadId?: string;
  session?: SessionRolloutInfo;
}

/**
 * 监听任务总览条目
 */
export interface WatchListItem {
  watchId: string;
  threadId: string;
  cwd?: string;
  status: WatchStatus;
  transportUsed: 'queue' | 'exec_resume';
  resumeWarning?: string;
  exclusiveDesktop?: boolean;
  desktopLockState?: DesktopLockState;
  completed: boolean;
  eventCount: number;
  createdAt: string;
  finishedAt?: string;
}

/**
 * 生成唯一监听 ID，例如 wch_20261127141000_a1b2c3
 */
function generateWatchId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  return `wch_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
}

function defaultSessionCreator(
  options: CreateSessionOptions,
  sessionsDir: string,
  customCodexBin?: string,
  defaultProjectCwd?: string,
): Promise<CreateSessionResult> {
  if (options.desktopVisible === false) {
    return createCodexSession(options, sessionsDir, customCodexBin);
  }
  return createDesktopVisibleSession(options, sessionsDir, customCodexBin, defaultProjectCwd);
}

/**
 * 已有 Codex 会话双向通信协调器：
 * 支持自动建槽（默认以 source=vscode 在 Codex Desktop 可见）、默认单会话绑定、多分支并发隔离、
 * codex queue + exec_resume 双通道无降级驱动与原生 fs.watch 监听 rollout JSONL。
 */
export class SessionBridgeManager {
  private readonly watches = new Map<string, WatchEntry>();
  private readonly sessionMeta = new Map<string, SessionRuntimeMeta>();
  private defaultThreadId?: string;
  private desktopLockHolderWatchId?: string;
  private readonly desktopLockQueue: DesktopLockQueueItem[] = [];
  private shuttingDown = false;
  private readonly effectiveCreator: (
    options: CreateSessionOptions,
    sessionsDir: string,
    customCodexBin?: string,
  ) => Promise<CreateSessionResult>;
  private readonly effectiveThreadNamer: ThreadNamerFn;

  constructor(
    private readonly config: BridgeConfig,
    private readonly queueSender: QueueSenderFn = enqueueCodexMessage,
    private readonly watcherFn: RolloutWatcherFn = watchRolloutCompletion,
    sessionCreator?: SessionCreatorFn,
    private readonly execResumeStarter: ExecResumeStarterFn = startExecResume,
    private readonly sessionArchiver: SessionArchiverFn = archiveCodexSession,
    threadNamer?: ThreadNamerFn,
  ) {
    this.effectiveCreator =
      sessionCreator ??
      ((options, sessionsDir, customCodexBin) =>
        defaultSessionCreator(options, sessionsDir, customCodexBin, this.config.defaultProjectCwd));
    this.effectiveThreadNamer =
      threadNamer ??
      ((threadId, name, cwd) =>
        setCodexThreadName(threadId, name, {
          cwd,
          codexHome: this.config.codexHome,
          customCodexBin: this.config.codexBin,
        }));
  }

  /**
   * 绑定、查看或清除当前默认的目标 Codex 会话
   */
  bindSession(threadId?: string, options?: { clear?: boolean }): BindSessionResult {
    if (options?.clear) {
      this.defaultThreadId = undefined;
      return { bound: false };
    }
    const target = threadId?.trim() || this.defaultThreadId;
    if (!target) {
      return { bound: false };
    }
    const session = locateRolloutFile(this.config.sessionsDir, target);
    this.defaultThreadId = session.threadId;
    if (session.cwd && !this.sessionMeta.get(session.threadId)?.cwd) {
      this.mergeSessionMeta(session.threadId, { cwd: session.cwd });
    }
    return {
      bound: true,
      defaultThreadId: session.threadId,
      session,
    };
  }

  /**
   * 在指定工作目录（如独立 git worktree）冷启动创建全新持久化 Codex 会话并返回 Thread ID
   * 创建后自动记住其 cwd 与 preferredTransport="exec_resume"，避免多路并发时掉进无主 daemon 队列陷阱
   */
  async createSession(input: CreateSessionOptions): Promise<CreateSessionResult> {
    if (this.shuttingDown) {
      throw new Error('MCP 服务正在关闭，无法创建新的 Codex 会话。');
    }

    const created = await this.effectiveCreator(input, this.config.sessionsDir, this.config.codexBin);
    this.mergeSessionMeta(created.threadId, {
      preferredTransport: 'exec_resume',
      cwd: created.cwd,
      ...(created.writableRoots?.length ? { writableRoots: created.writableRoots } : {}),
      autoNamePending: !created.name,
    });

    let bound = false;
    if (input.bind === true) {
      this.defaultThreadId = created.threadId;
      bound = true;
    }

    return {
      ...created,
      bound,
    };
  }

  /**
   * 通过官方 app-server `thread/archive` / `thread/unarchive` 归档或恢复指定 Codex 会话（不读写 SQLite）；
   * 归档前自动取消并释放该会话在本 MCP 内的活跃监听句柄与子进程，命中默认绑定时同步解绑。
   */
  async archiveSession(input: ArchiveSessionOptions = {}): Promise<ArchiveSessionResult> {
    if (this.shuttingDown) {
      throw new Error('MCP 服务正在关闭，无法执行会话归档。');
    }

    const threadId = this.resolveTargetThreadId(input.threadId);
    const unarchive = input.unarchive === true;
    const cancelledWatchIds: string[] = [];

    if (!unarchive) {
      for (const entry of this.watches.values()) {
        if (entry.threadId === threadId && !TERMINAL_STATUSES.has(entry.status)) {
          await this.cancelWatch(entry.watchId);
          cancelledWatchIds.push(entry.watchId);
        }
      }
    }

    const res = await this.sessionArchiver(
      {
        threadId,
        unarchive,
        timeoutSec: input.timeoutSec,
        configOverrides: input.configOverrides,
      },
      this.config.codexHome,
      this.config.codexBin,
    );

    let unboundDefault = false;
    if (res.archived) {
      if (this.defaultThreadId === threadId) {
        this.defaultThreadId = undefined;
        unboundDefault = true;
      }
      this.sessionMeta.delete(threadId);
    }

    const hint = res.archived
      ? 'Codex 会话已归档；如需同步归档 Antigravity 会话，请调用 ConversationService/UpdateConversation({"annotations": {"archived": true}})。'
      : 'Codex 会话已从 archived_sessions 恢复为活跃状态。';

    return {
      threadId: res.threadId,
      action: res.action,
      archived: res.archived,
      cancelledWatchIds,
      unboundDefault,
      attempts: res.attempts,
      ...(res.rolloutFile ? { rolloutFile: res.rolloutFile } : {}),
      hint,
    };
  }

  /**
   * 扫描 $CODEX_HOME/sessions 列出已有会话（纯文件系统操作，不读 SQLite）
   */
  listSessions(options?: { limit?: number; threadIdPrefix?: string }): {
    sessionsDir: string;
    defaultThreadId?: string;
    totalReturned: number;
    sessions: SessionRolloutInfo[];
  } {
    const sessions = listSessions(this.config.sessionsDir, options);
    return {
      sessionsDir: this.config.sessionsDir,
      defaultThreadId: this.defaultThreadId,
      totalReturned: sessions.length,
      sessions,
    };
  }

  /**
   * 列出所有活跃及历史监听任务摘要，方便多路并发编排一眼追踪状态
   */
  listWatches(options?: { status?: WatchStatus; limit?: number }): {
    total: number;
    watchingCount: number;
    defaultThreadId?: string;
    desktopLockHolderWatchId?: string;
    desktopQueueLength: number;
    watches: WatchListItem[];
  } {
    const all = Array.from(this.watches.values()).sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    const watchingCount = all.filter((item) => item.status === 'watching').length;
    const filtered = options?.status ? all.filter((item) => item.status === options.status) : all;
    const limit = Math.max(1, Math.min(options?.limit ?? 30, 200));

    return {
      total: filtered.length,
      watchingCount,
      defaultThreadId: this.defaultThreadId,
      desktopLockHolderWatchId: this.desktopLockHolderWatchId,
      desktopQueueLength: this.desktopLockQueue.length,
      watches: filtered.slice(0, limit).map((item) => ({
        watchId: item.watchId,
        threadId: item.threadId,
        cwd: item.cwd,
        status: item.status,
        transportUsed: item.transportUsed,
        resumeWarning: item.resumeWarning,
        exclusiveDesktop: item.exclusiveDesktop,
        desktopLockState: item.desktopLockState,
        completed: TERMINAL_STATUSES.has(item.status),
        eventCount: item.eventCount,
        createdAt: item.createdAt,
        finishedAt: item.finishedAt,
      })),
    };
  }

  /**
   * 记录当前 rollout 字节偏移并挂起原生文件监听，随后通过 `codex queue` 或 `codex exec resume` 驱动目标会话执行；
   * 若开启 `exclusiveDesktop=true`，则通过 FIFO 桌面独占锁自动串行排队，避免多个 Computer Use 任务抢占键鼠。
   */
  async sendAndWatch(input: SendAndWatchInput): Promise<SendAndWatchOutput> {
    if (this.shuttingDown) {
      throw new Error('MCP 服务正在关闭，无法发起新的会话派单。');
    }

    const targetThreadId = this.resolveTargetThreadId(input.threadId);
    const sessionInfo = locateRolloutFile(this.config.sessionsDir, targetThreadId);

    // 仅在尚未绑定任何默认会话时自动记住；已绑定后并发传其他 thread_id 绝不覆盖 defaultThreadId
    if (!this.defaultThreadId) {
      this.defaultThreadId = sessionInfo.threadId;
    }

    const cachedMeta = this.sessionMeta.get(sessionInfo.threadId);
    const effectiveCwd = input.cwd?.trim() || cachedMeta?.cwd || sessionInfo.cwd;
    const effectiveWritableRoots = this.mergeWritableRoots(cachedMeta?.writableRoots, input.writableRoots);
    if (effectiveCwd && !cachedMeta?.cwd) {
      this.mergeSessionMeta(sessionInfo.threadId, { cwd: effectiveCwd });
    }

    // 兜底自动命名：若本 MCP 创建会话时未设置标题，则在首条真实任务到达时自动提炼任务概要补设侧边栏标题（异步不阻塞派单）
    if (cachedMeta?.autoNamePending && !sessionInfo.name) {
      const derivedTitle = deriveSessionTitle(input.message);
      this.mergeSessionMeta(sessionInfo.threadId, { autoNamePending: false });
      if (derivedTitle) {
        void this.effectiveThreadNamer(sessionInfo.threadId, derivedTitle, effectiveCwd).catch((err) => {
          console.error(
            `[codex-dispatch-mcp] 自动补设会话 ${sessionInfo.threadId} 标题失败（忽略并继续）：${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
    }

    const requestedTransport = input.transport ?? this.config.defaultTransport;
    let initialTransport: 'queue' | 'exec_resume';
    if (requestedTransport === 'exec_resume') {
      initialTransport = 'exec_resume';
    } else if (requestedTransport === 'queue') {
      initialTransport = 'queue';
    } else {
      initialTransport = cachedMeta?.preferredTransport === 'exec_resume' ? 'exec_resume' : 'queue';
    }

    const exclusiveDesktop = input.exclusiveDesktop === true;
    const startOffset = sessionInfo.sizeBytes;
    const timeoutSec = input.timeoutSec && input.timeoutSec > 0 ? input.timeoutSec : this.config.defaultTimeoutSec;
    const watchId = generateWatchId();
    const abortController = new AbortController();

    const entry: WatchEntry = {
      watchId,
      threadId: sessionInfo.threadId,
      cwd: effectiveCwd,
      rolloutFile: sessionInfo.rolloutFile,
      startOffset,
      latestOffset: startOffset,
      status: 'watching',
      transportUsed: initialTransport,
      exclusiveDesktop,
      desktopLockState: exclusiveDesktop ? 'queued' : 'none',
      createdAt: new Date().toISOString(),
      abortController,
      promise: undefined as unknown as Promise<WatchCompletionResult>,
      eventCount: 0,
      recentEvents: [],
    };

    if (!exclusiveDesktop) {
      this.watches.set(watchId, entry);
      return this.startWatchExecution({
        entry,
        input,
        initialTransport,
        requestedTransport,
        effectiveCwd,
        effectiveWritableRoots,
        timeoutSec,
        deleteOnStartFailure: true,
      });
    }

    // 申请物理桌面键鼠独占锁：无人持有则立即占位执行，否则进入 FIFO 排队队列
    if (!this.desktopLockHolderWatchId) {
      this.desktopLockHolderWatchId = watchId;
      entry.desktopLockState = 'held';
      this.watches.set(watchId, entry);

      const output = await this.startWatchExecution({
        entry,
        input,
        initialTransport,
        requestedTransport,
        effectiveCwd,
        effectiveWritableRoots,
        timeoutSec,
        deleteOnStartFailure: true,
        onLockRelease: () => this.releaseDesktopLock(watchId),
      });
      return {
        ...output,
        exclusiveDesktop: true,
        desktopLockState: entry.desktopLockState,
        desktopQueuePosition: 0,
      };
    }

    // 已有其他独占任务正在执行，创建延迟完成 Promise 并排入 FIFO 队列
    let resolveDeferred!: (res: WatchCompletionResult) => void;
    const deferredPromise = new Promise<WatchCompletionResult>((resolve) => {
      resolveDeferred = resolve;
    });
    entry.promise = deferredPromise;
    entry.desktopLockState = 'queued';
    this.watches.set(watchId, entry);

    const queueItem: DesktopLockQueueItem = {
      watchId,
      entry,
      start: () => {
        void (async () => {
          try {
            await this.startWatchExecution({
              entry,
              input,
              initialTransport,
              requestedTransport,
              effectiveCwd,
              effectiveWritableRoots,
              timeoutSec,
              deleteOnStartFailure: false,
              replaceEntryPromise: false,
              onLockRelease: () => this.releaseDesktopLock(watchId),
              onWatchSettled: (res) => {
                resolveDeferred(res);
              },
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            entry.status = 'error';
            entry.finishedAt = new Date().toISOString();
            entry.desktopLockState = 'released';
            const errResult: WatchCompletionResult = {
              watchId,
              threadId: entry.threadId,
              status: 'error',
              transportUsed: entry.transportUsed,
              resumeWarning: entry.resumeWarning,
              exclusiveDesktop: true,
              desktopLockState: 'released',
              error: errMsg,
              rolloutFile: entry.rolloutFile,
              startOffset: entry.startOffset,
              endOffset: entry.latestOffset,
              eventCount: entry.eventCount,
              recentEvents: [...entry.recentEvents],
              tokenUsage: entry.tokenUsage,
            };
            entry.result = errResult;
            this.releaseDesktopLock(watchId);
            resolveDeferred(errResult);
          }
        })();
      },
      cancel: () => {
        const idx = this.desktopLockQueue.indexOf(queueItem);
        if (idx !== -1) {
          this.desktopLockQueue.splice(idx, 1);
        }
        entry.cancelQueued = undefined;
        if (TERMINAL_STATUSES.has(entry.status)) {
          return;
        }
        entry.status = 'cancelled';
        entry.desktopLockState = 'released';
        entry.finishedAt = new Date().toISOString();
        const cancelledResult: WatchCompletionResult = {
          watchId,
          threadId: entry.threadId,
          status: 'cancelled',
          transportUsed: entry.transportUsed,
          exclusiveDesktop: true,
          desktopLockState: 'released',
          rolloutFile: entry.rolloutFile,
          startOffset: entry.startOffset,
          endOffset: entry.latestOffset,
          eventCount: entry.eventCount,
          recentEvents: [...entry.recentEvents],
          tokenUsage: entry.tokenUsage,
        };
        entry.result = cancelledResult;
        resolveDeferred(cancelledResult);
      },
    };

    entry.cancelQueued = queueItem.cancel;
    this.desktopLockQueue.push(queueItem);
    const desktopQueuePosition = this.desktopLockQueue.length;

    return {
      watchId,
      threadId: sessionInfo.threadId,
      cwd: effectiveCwd,
      status: 'watching',
      transportUsed: initialTransport,
      exclusiveDesktop: true,
      desktopLockState: 'queued',
      desktopQueuePosition,
      rolloutFile: sessionInfo.rolloutFile,
      startOffset,
    };
  }

  /**
   * 真正挂起 rollout 原生文件监听并下发 Codex 任务（支持即时执行与队列唤醒执行）
   */
  private async startWatchExecution(params: {
    entry: WatchEntry;
    input: SendAndWatchInput;
    initialTransport: 'queue' | 'exec_resume';
    requestedTransport: DispatchTransport;
    effectiveCwd?: string;
    effectiveWritableRoots?: string[];
    timeoutSec: number;
    deleteOnStartFailure: boolean;
    replaceEntryPromise?: boolean;
    onLockRelease?: () => void;
    onWatchSettled?: (result: WatchCompletionResult) => void;
  }): Promise<SendAndWatchOutput> {
    const {
      entry,
      input,
      initialTransport,
      requestedTransport,
      effectiveCwd,
      effectiveWritableRoots,
      timeoutSec,
      deleteOnStartFailure,
      replaceEntryPromise = true,
      onLockRelease,
      onWatchSettled,
    } = params;

    // 唤醒执行前重新读取最新 rollout 分片与偏移，避免排队期间同一会话发生写入导致旧偏移滞后
    const latestSessionInfo = locateRolloutFile(this.config.sessionsDir, entry.threadId);
    const startOffset = latestSessionInfo.sizeBytes;
    entry.rolloutFile = latestSessionInfo.rolloutFile;
    entry.startOffset = startOffset;
    entry.latestOffset = startOffset;

    let lockReleased = false;
    const ensureLockReleased = () => {
      if (lockReleased) {
        return;
      }
      lockReleased = true;
      onLockRelease?.();
    };

    const watchPromise = this.watcherFn({
      sessionsDir: this.config.sessionsDir,
      threadId: entry.threadId,
      filePath: entry.rolloutFile,
      startOffset,
      requireNewTurn: true,
      timeoutSec,
      signal: entry.abortController.signal,
      onEvent: (ev: ParsedRolloutEvent) => {
        entry.eventCount += 1;
        entry.recentEvents.push(ev.summary);
        if (entry.recentEvents.length > MAX_RECENT_EVENTS) {
          entry.recentEvents.splice(0, entry.recentEvents.length - MAX_RECENT_EVENTS);
        }
        if (ev.tokenUsage) {
          entry.tokenUsage = ev.tokenUsage;
        }
        this.refreshLatestOffset(entry);
      },
    })
      .then((res) => {
        let finalStatus = res.status;
        let finalError = res.error;
        let finalMessage = res.lastAgentMessage;

        if (finalStatus === 'cancelled' && entry.execFallbackError) {
          finalStatus = 'error';
          finalError = entry.execFallbackError;
        } else if (finalStatus === 'cancelled' && entry.execFallbackMessage !== undefined) {
          finalStatus = 'completed';
          finalMessage = entry.execFallbackMessage;
        }

        if (entry.exclusiveDesktop) {
          entry.desktopLockState = 'released';
        }

        const enriched: WatchCompletionResult = {
          ...res,
          watchId: entry.watchId,
          status: finalStatus,
          error: finalError,
          lastAgentMessage: finalMessage,
          transportUsed: entry.transportUsed,
          resumeWarning: entry.resumeWarning,
          exclusiveDesktop: entry.exclusiveDesktop,
          desktopLockState: entry.desktopLockState,
        };
        entry.status = enriched.status;
        entry.latestOffset = enriched.endOffset;
        entry.finishedAt = new Date().toISOString();
        entry.result = enriched;
        ensureLockReleased();
        onWatchSettled?.(enriched);
        return enriched;
      })
      .catch((err) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (entry.exclusiveDesktop) {
          entry.desktopLockState = 'released';
        }
        const errResult: WatchCompletionResult = {
          watchId: entry.watchId,
          threadId: entry.threadId,
          status: 'error',
          transportUsed: entry.transportUsed,
          resumeWarning: entry.resumeWarning,
          exclusiveDesktop: entry.exclusiveDesktop,
          desktopLockState: entry.desktopLockState,
          error: errMsg,
          rolloutFile: entry.rolloutFile,
          startOffset: entry.startOffset,
          endOffset: entry.latestOffset,
          eventCount: entry.eventCount,
          recentEvents: [...entry.recentEvents],
          tokenUsage: entry.tokenUsage,
        };
        entry.status = 'error';
        entry.finishedAt = new Date().toISOString();
        entry.result = errResult;
        ensureLockReleased();
        onWatchSettled?.(errResult);
        return errResult;
      });

    if (replaceEntryPromise) {
      entry.promise = watchPromise;
    }

    if (initialTransport === 'exec_resume') {
      this.launchExecResumeDriver(entry, {
        threadId: entry.threadId,
        message: input.message,
        cwd: effectiveCwd,
        writableRoots: effectiveWritableRoots,
        model: input.model,
        skipGitRepoCheck: input.skipGitRepoCheck,
        configOverrides: input.configOverrides,
        remote: input.remote,
        remoteAuthTokenEnv: input.remoteAuthTokenEnv,
      });

      return {
        watchId: entry.watchId,
        threadId: entry.threadId,
        cwd: effectiveCwd,
        status: 'watching',
        transportUsed: 'exec_resume',
        exclusiveDesktop: entry.exclusiveDesktop,
        desktopLockState: entry.desktopLockState,
        rolloutFile: entry.rolloutFile,
        startOffset,
      };
    }

    // 在监听已挂起的前提下调用 codex queue 投递消息，避免丢失极快响应
    let queueResult: QueueSendResult;
    try {
      queueResult = await this.queueSender(
        {
          threadId: entry.threadId,
          message: input.message,
          resume: input.resume ?? this.config.defaultResume,
          cwd: effectiveCwd,
          profile: input.profile,
          configOverrides: input.configOverrides,
          remote: input.remote,
          remoteAuthTokenEnv: input.remoteAuthTokenEnv,
        },
        this.config.codexBin,
      );
    } catch (err) {
      entry.abortController.abort();
      await watchPromise.catch(() => undefined);
      if (deleteOnStartFailure) {
        this.watches.delete(entry.watchId);
      }
      ensureLockReleased();
      throw err;
    }

    if (!queueResult.ok) {
      entry.abortController.abort();
      await watchPromise.catch(() => undefined);
      if (deleteOnStartFailure) {
        this.watches.delete(entry.watchId);
      }
      ensureLockReleased();
      const errDetail = queueResult.stderr || queueResult.stdout || `退出码 ${queueResult.exitCode}`;
      throw new Error(`调用 ${queueResult.commandSummary} 投递消息失败：${errDetail}`);
    }

    if (queueResult.resumeWarning) {
      entry.resumeWarning = queueResult.resumeWarning;

      if (input.strictResume) {
        entry.abortController.abort();
        await watchPromise.catch(() => undefined);
        if (deleteOnStartFailure) {
          this.watches.delete(entry.watchId);
        }
        ensureLockReleased();
        throw new Error(
          `codex queue --resume 唤醒会话失败（strict_resume 已拦截静默假成功）：${queueResult.resumeWarning}`,
        );
      }

      if (requestedTransport === 'auto' && input.fallbackOnResumeWarning !== false) {
        // 自动接管：记住该会话后续优先走 exec_resume，并立即拉起进程驱动，不丢弃已挂起的原生 fs.watch
        entry.transportUsed = 'exec_resume';
        this.mergeSessionMeta(entry.threadId, { preferredTransport: 'exec_resume' });
        this.launchExecResumeDriver(entry, {
          threadId: entry.threadId,
          message: input.message,
          cwd: effectiveCwd,
          writableRoots: effectiveWritableRoots,
          model: input.model,
          skipGitRepoCheck: input.skipGitRepoCheck,
          configOverrides: input.configOverrides,
          remote: input.remote,
          remoteAuthTokenEnv: input.remoteAuthTokenEnv,
        });
      }
    }

    entry.queueOutput = queueResult.stdout || undefined;

    return {
      watchId: entry.watchId,
      threadId: entry.threadId,
      cwd: effectiveCwd,
      status: 'watching',
      transportUsed: entry.transportUsed,
      resumeWarning: entry.resumeWarning,
      exclusiveDesktop: entry.exclusiveDesktop,
      desktopLockState: entry.desktopLockState,
      rolloutFile: entry.rolloutFile,
      startOffset,
      queueOutput: entry.queueOutput,
    };
  }

  /**
   * 释放当前桌面独占锁并按 FIFO 顺序唤醒队列中的下一个任务
   */
  private releaseDesktopLock(watchId: string): void {
    const currentEntry = this.watches.get(watchId);
    if (currentEntry && currentEntry.exclusiveDesktop && currentEntry.desktopLockState !== 'released') {
      currentEntry.desktopLockState = 'released';
    }
    if (this.desktopLockHolderWatchId !== watchId) {
      return;
    }
    this.desktopLockHolderWatchId = undefined;

    while (this.desktopLockQueue.length > 0 && !this.shuttingDown) {
      const nextItem = this.desktopLockQueue.shift()!;
      if (TERMINAL_STATUSES.has(nextItem.entry.status)) {
        continue;
      }
      this.desktopLockHolderWatchId = nextItem.watchId;
      nextItem.entry.desktopLockState = 'held';
      nextItem.entry.cancelQueued = undefined;
      nextItem.start();
      break;
    }
  }

  /**
   * 一步派发消息并通过原生文件监听等待回传；
   * 若超出单次安全等待窗口（默认 45 秒），返回 status="watching" + watchId 供接力续航，后台监听不会中断
   */
  async ask(input: SendAndWatchInput): Promise<WatchCompletionResult> {
    const sent = await this.sendAndWatch(input);
    const waitWindowSec =
      input.waitWindowSec !== undefined ? input.waitWindowSec : this.config.defaultWaitWindowSec;

    return this.waitReply({
      watchId: sent.watchId,
      waitWindowSec,
    });
  }

  /**
   * 等待指定 watch_id 或接管等待指定 thread_id 的下一轮完成结果
   */
  async waitReply(params: {
    watchId?: string;
    threadId?: string;
    fromOffset?: number;
    timeoutSec?: number;
    waitWindowSec?: number;
  }): Promise<WatchCompletionResult> {
    if (params.watchId) {
      const entry = this.requireWatch(params.watchId);
      if (entry.result) {
        return entry.result;
      }

      const effectiveWindowSec =
        params.waitWindowSec !== undefined
          ? params.waitWindowSec
          : params.timeoutSec !== undefined
            ? params.timeoutSec
            : this.config.defaultWaitWindowSec;

      if (effectiveWindowSec > 0) {
        let timer: NodeJS.Timeout | undefined;
        const waitSlice = await Promise.race([
          entry.promise.then((res) => ({ done: true as const, res })),
          new Promise<{ done: false }>((resolve) => {
            timer = setTimeout(() => resolve({ done: false }), effectiveWindowSec * 1000);
            timer.unref?.();
          }),
        ]);
        if (timer) {
          clearTimeout(timer);
        }
        if (waitSlice.done) {
          return waitSlice.res;
        }

        this.refreshLatestOffset(entry);
        const waitAction =
          entry.desktopLockState === 'queued'
            ? `该任务正在物理桌面独占锁队列中排队等待前序 Computer Use 任务完成。请直接调用 codex_wait_reply(watch_id="${entry.watchId}") 继续等待结果，切勿轮询或 sleep。`
            : `Codex 仍在执行长任务，后台原生文件监听未中断。请直接调用 codex_wait_reply(watch_id="${entry.watchId}") 继续等待结果，切勿轮询或 sleep。`;
        return {
          watchId: entry.watchId,
          threadId: entry.threadId,
          status: entry.status,
          transportUsed: entry.transportUsed,
          resumeWarning: entry.resumeWarning,
          exclusiveDesktop: entry.exclusiveDesktop,
          desktopLockState: entry.desktopLockState,
          timedOutWaitWindow: true,
          nextAction: waitAction,
          rolloutFile: entry.rolloutFile,
          startOffset: entry.startOffset,
          endOffset: entry.latestOffset,
          eventCount: entry.eventCount,
          recentEvents: [...entry.recentEvents],
          tokenUsage: entry.tokenUsage,
        };
      }

      return entry.promise;
    }

    const targetThreadId = this.resolveTargetThreadId(params.threadId);

    // 接管监听模式：直接基于 thread_id 挂起一次原生文件监听（仅未绑定默认会话时记录）
    const sessionInfo = locateRolloutFile(this.config.sessionsDir, targetThreadId);
    if (!this.defaultThreadId) {
      this.defaultThreadId = sessionInfo.threadId;
    }

    const startOffset = params.fromOffset ?? sessionInfo.sizeBytes;
    const timeoutSec = params.timeoutSec && params.timeoutSec > 0 ? params.timeoutSec : this.config.defaultTimeoutSec;
    const watchId = generateWatchId();
    const abortController = new AbortController();

    const entry: WatchEntry = {
      watchId,
      threadId: sessionInfo.threadId,
      cwd: this.sessionMeta.get(sessionInfo.threadId)?.cwd ?? sessionInfo.cwd,
      rolloutFile: sessionInfo.rolloutFile,
      startOffset,
      latestOffset: startOffset,
      status: 'watching',
      transportUsed: 'queue',
      exclusiveDesktop: false,
      desktopLockState: 'none',
      createdAt: new Date().toISOString(),
      abortController,
      promise: undefined as unknown as Promise<WatchCompletionResult>,
      eventCount: 0,
      recentEvents: [],
    };

    const watchPromise = this.watcherFn({
      sessionsDir: this.config.sessionsDir,
      threadId: sessionInfo.threadId,
      filePath: sessionInfo.rolloutFile,
      startOffset,
      requireNewTurn: false,
      timeoutSec,
      signal: abortController.signal,
      onEvent: (ev: ParsedRolloutEvent) => {
        entry.eventCount += 1;
        entry.recentEvents.push(ev.summary);
        if (entry.recentEvents.length > MAX_RECENT_EVENTS) {
          entry.recentEvents.splice(0, entry.recentEvents.length - MAX_RECENT_EVENTS);
        }
        if (ev.tokenUsage) {
          entry.tokenUsage = ev.tokenUsage;
        }
        this.refreshLatestOffset(entry);
      },
    }).then((res) => {
      const enriched: WatchCompletionResult = { ...res, watchId, transportUsed: entry.transportUsed };
      entry.status = enriched.status;
      entry.latestOffset = enriched.endOffset;
      entry.finishedAt = new Date().toISOString();
      entry.result = enriched;
      return enriched;
    });

    entry.promise = watchPromise;
    this.watches.set(watchId, entry);

    const effectiveWindowSec =
      params.waitWindowSec !== undefined ? params.waitWindowSec : this.config.defaultWaitWindowSec;
    if (effectiveWindowSec > 0) {
      return this.waitReply({ watchId, waitWindowSec: effectiveWindowSec });
    }
    return watchPromise;
  }

  /**
   * 查询指定 watch_id 的当前状态与最新事件摘要
   */
  getWatchStatus(watchId: string, tailEvents = 10): WatchStatusView {
    const entry = this.requireWatch(watchId);
    const tail = Math.max(0, Math.min(tailEvents, MAX_RECENT_EVENTS));
    return {
      watchId: entry.watchId,
      threadId: entry.threadId,
      cwd: entry.cwd,
      status: entry.status,
      transportUsed: entry.transportUsed,
      resumeWarning: entry.resumeWarning,
      exclusiveDesktop: entry.exclusiveDesktop,
      desktopLockState: entry.desktopLockState,
      completed: TERMINAL_STATUSES.has(entry.status),
      createdAt: entry.createdAt,
      finishedAt: entry.finishedAt,
      rolloutFile: entry.rolloutFile,
      startOffset: entry.startOffset,
      latestOffset: entry.latestOffset,
      eventCount: entry.eventCount,
      recentEvents: tail === 0 ? [] : entry.recentEvents.slice(-tail),
      tokenUsage: entry.tokenUsage,
      result: entry.result,
    };
  }

  /**
   * 取消指定 watch_id 的原生文件监听并同步终止关联的 exec_resume 子进程（不影响保留原会话）
   */
  async cancelWatch(watchId: string): Promise<{ watchId: string; status: WatchStatus; changed: boolean }> {
    const entry = this.requireWatch(watchId);
    if (TERMINAL_STATUSES.has(entry.status)) {
      return {
        watchId: entry.watchId,
        status: entry.status,
        changed: false,
      };
    }

    if (entry.cancelQueued) {
      entry.cancelQueued();
      const finalResult = await entry.promise;
      return {
        watchId: entry.watchId,
        status: finalResult.status,
        changed: true,
      };
    }

    if (entry.execHandle) {
      await entry.execHandle.cancel().catch(() => undefined);
    }
    entry.abortController.abort();
    const finalResult = await entry.promise;
    return {
      watchId: entry.watchId,
      status: finalResult.status,
      changed: true,
    };
  }

  /**
   * 服务关闭时释放全部活跃的 fs.watch 句柄并终止关联子进程
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const pending: Array<Promise<unknown>> = [];
    for (const entry of this.watches.values()) {
      if (!TERMINAL_STATUSES.has(entry.status)) {
        if (entry.cancelQueued) {
          entry.cancelQueued();
          pending.push(entry.promise.catch(() => undefined));
          continue;
        }
        if (entry.execHandle) {
          pending.push(entry.execHandle.cancel().catch(() => undefined));
        }
        entry.abortController.abort();
        pending.push(entry.promise.catch(() => undefined));
      }
    }
    this.desktopLockHolderWatchId = undefined;
    await Promise.all(pending);
  }

  private launchExecResumeDriver(entry: WatchEntry, execOptions: ExecResumeOptions): void {
    const handle = this.execResumeStarter(execOptions, this.config.codexBin);
    entry.execHandle = handle;

    void handle.completion
      .then((execDone) => {
        if (TERMINAL_STATUSES.has(entry.status) || entry.abortController.signal.aborted) {
          return;
        }
        // 给 fs.watch 留一小段冲刷尾部文件事件的窗口，避免子进程刚退出时抢在任务完成前误判
        const flushDelayMs = execDone.exitCode === 0 ? 300 : 150;
        const flushTimer = setTimeout(() => {
          if (TERMINAL_STATUSES.has(entry.status) || entry.abortController.signal.aborted) {
            return;
          }
          if (execDone.exitCode === 0 && execDone.lastMessage !== undefined) {
            entry.execFallbackMessage = execDone.lastMessage;
            entry.abortController.abort();
            return;
          }
          const reason =
            execDone.stderr ||
            (execDone.signal ? `子进程被信号终止 (${execDone.signal})` : `codex exec resume 退出码 ${execDone.exitCode}`);
          entry.execFallbackError = `codex exec resume 执行失败：${reason}`;
          entry.abortController.abort();
        }, flushDelayMs);
        flushTimer.unref?.();
      })
      .catch((err) => {
        if (TERMINAL_STATUSES.has(entry.status) || entry.abortController.signal.aborted) {
          return;
        }
        entry.execFallbackError = `codex exec resume 异常：${err instanceof Error ? err.message : String(err)}`;
        entry.abortController.abort();
      });
  }

  private mergeWritableRoots(base?: string[], extra?: string[]): string[] | undefined {
    const combined = [...(base ?? []), ...(extra ?? [])].map((s) => s.trim()).filter(Boolean);
    if (combined.length === 0) {
      return undefined;
    }
    return Array.from(new Set(combined));
  }

  private mergeSessionMeta(threadId: string, patch: SessionRuntimeMeta): void {
    const prev = this.sessionMeta.get(threadId) ?? {};
    this.sessionMeta.set(threadId, { ...prev, ...patch });
  }

  private resolveTargetThreadId(explicitThreadId?: string): string {
    const resolved = explicitThreadId?.trim() || this.defaultThreadId;
    if (!resolved) {
      throw new Error('尚未绑定 Codex 会话，请先传入 thread_id、调用 codex_bind 或使用 codex_create_session 创建会话。');
    }
    return resolved;
  }

  private refreshLatestOffset(entry: WatchEntry): void {
    try {
      const stat = fs.statSync(entry.rolloutFile);
      if (stat.size > entry.latestOffset) {
        entry.latestOffset = stat.size;
      }
    } catch {
      // 忽略暂态读取失败
    }
  }

  private requireWatch(watchId: string): WatchEntry {
    const entry = this.watches.get(watchId);
    if (!entry) {
      throw new Error(`未找到监听任务：${watchId}`);
    }
    return entry;
  }
}
