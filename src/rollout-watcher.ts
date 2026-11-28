import fs from 'node:fs';
import path from 'node:path';
import { RolloutJsonlParser } from './rollout-parser.js';
import { isRolloutFileForThread, locateRolloutFile } from './session-locator.js';
import type {
  ParsedRolloutEvent,
  RolloutEventSummary,
  RolloutTokenUsage,
  RolloutWatchOptions,
  WatchCompletionResult,
} from './types.js';

const MAX_RECENT_EVENTS = 30;
const READ_CHUNK_SIZE = 64 * 1024;

/**
 * 从指定字节偏移量增量读取文件内容，返回读取到的文本与新偏移量
 */
function readIncrementalRange(filePath: string, fromOffset: number): { text: string; newOffset: number } {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= fromOffset) {
      return { text: '', newOffset: fromOffset };
    }

    fd = fs.openSync(filePath, 'r');
    let cursor = fromOffset;
    const chunks: Buffer[] = [];

    while (cursor < stat.size) {
      const toRead = Math.min(READ_CHUNK_SIZE, stat.size - cursor);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, cursor);
      if (bytesRead <= 0) {
        break;
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      cursor += bytesRead;
    }

    return {
      text: chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '',
      newOffset: cursor,
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 基于操作系统原生文件事件（fs.watch：Windows IOCP / macOS kqueue / Linux inotify）
 * 增量监听指定 Codex 会话的 rollout JSONL 文件，零轮询、零 sleep、不读写 SQLite。
 */
export function watchRolloutCompletion(options: RolloutWatchOptions): Promise<WatchCompletionResult> {
  return new Promise((resolve) => {
    let activeFile = path.resolve(options.filePath);
    let offset = Math.max(0, options.startOffset);
    let parser = new RolloutJsonlParser();
    let seenNewTurn = !options.requireNewTurn;
    let activeTurnId: string | undefined;
    let fallbackAssistantMessage: string | undefined;
    let latestUsage: RolloutTokenUsage | undefined;
    let eventCount = 0;
    const recentEvents: RolloutEventSummary[] = [];

    let settled = false;
    let draining = false;
    let drainPending = false;
    let dirWatcher: fs.FSWatcher | undefined;
    let fileWatcher: fs.FSWatcher | undefined;
    let sessionsWatcher: fs.FSWatcher | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      for (const w of [fileWatcher, dirWatcher, sessionsWatcher]) {
        if (w) {
          try {
            w.close();
          } catch {
            // 忽略 watcher 关闭异常
          }
        }
      }
      fileWatcher = undefined;
      dirWatcher = undefined;
      sessionsWatcher = undefined;
    };

    const finish = (partial: Omit<WatchCompletionResult, 'threadId' | 'rolloutFile' | 'startOffset' | 'endOffset' | 'eventCount' | 'recentEvents'>) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        threadId: options.threadId,
        rolloutFile: activeFile,
        startOffset: options.startOffset,
        endOffset: offset,
        eventCount,
        recentEvents: [...recentEvents],
        ...partial,
      });
    };

    const pushRecentEvent = (ev: ParsedRolloutEvent) => {
      eventCount += 1;
      recentEvents.push(ev.summary);
      if (recentEvents.length > MAX_RECENT_EVENTS) {
        recentEvents.splice(0, recentEvents.length - MAX_RECENT_EVENTS);
      }
      options.onEvent?.(ev);
    };

    const processEvents = (events: ParsedRolloutEvent[]): boolean => {
      for (const ev of events) {
        pushRecentEvent(ev);

        if (ev.tokenUsage) {
          latestUsage = ev.tokenUsage;
        }
        if (ev.assistantMessageCandidate) {
          fallbackAssistantMessage = ev.assistantMessageCandidate;
        }

        if (ev.eventKind === 'user_message') {
          seenNewTurn = true;
          continue;
        }

        if (ev.eventKind === 'task_started') {
          seenNewTurn = true;
          if (ev.turnId) {
            activeTurnId = ev.turnId;
          }
          continue;
        }

        if (ev.eventKind === 'task_complete') {
          if (!seenNewTurn) {
            continue;
          }
          // 若同时记录了 activeTurnId 与事件 turnId，则校验是否为同一回合（兼容 rootTurnId）
          if (
            activeTurnId &&
            ev.turnId &&
            ev.turnId !== activeTurnId &&
            ev.rootTurnId !== activeTurnId
          ) {
            continue;
          }

          finish({
            status: 'completed',
            turnId: ev.turnId ?? activeTurnId,
            rootTurnId: ev.rootTurnId,
            lastAgentMessage: ev.lastAgentMessage ?? fallbackAssistantMessage,
            durationMs: ev.durationMs,
            timeToFirstTokenMs: ev.timeToFirstTokenMs,
            tokenUsage: latestUsage,
          });
          return true;
        }

        if (ev.eventKind === 'turn_aborted') {
          if (!seenNewTurn) {
            continue;
          }
          if (
            activeTurnId &&
            ev.turnId &&
            ev.turnId !== activeTurnId &&
            ev.rootTurnId !== activeTurnId
          ) {
            continue;
          }

          finish({
            status: 'aborted',
            turnId: ev.turnId ?? activeTurnId,
            rootTurnId: ev.rootTurnId,
            abortReason: ev.abortReason ?? 'interrupted',
            lastAgentMessage: fallbackAssistantMessage,
            durationMs: ev.durationMs,
            tokenUsage: latestUsage,
          });
          return true;
        }
      }
      return false;
    };

    const bindActiveFileWatchers = () => {
      try {
        fileWatcher?.close();
      } catch {
        // 忽略关闭异常
      }
      try {
        dirWatcher?.close();
      } catch {
        // 忽略关闭异常
      }

      const targetDir = path.dirname(activeFile);
      const targetBase = path.basename(activeFile);

      try {
        fileWatcher = fs.watch(activeFile, { persistent: true }, () => {
          triggerDrain();
        });
        fileWatcher.on('error', () => {
          // 文件轮转或短暂不可访问时依赖目录 watcher 继续捕获
        });
      } catch {
        fileWatcher = undefined;
      }

      try {
        dirWatcher = fs.watch(targetDir, { persistent: true }, (_eventType, filename) => {
          if (!filename) {
            triggerDrain();
            return;
          }
          const nameStr = filename.toString();
          if (nameStr === targetBase || isRolloutFileForThread(nameStr, options.threadId)) {
            if (nameStr !== targetBase && isRolloutFileForThread(nameStr, options.threadId)) {
              maybeSwitchSegment();
            }
            triggerDrain();
          }
        });
        dirWatcher.on('error', () => {
          // 忽略目录监听非致命异常
        });
      } catch (err) {
        finish({
          status: 'error',
          error: `无法监听 rollout 目录 (${targetDir})：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    };

    const maybeSwitchSegment = () => {
      try {
        const latest = locateRolloutFile(options.sessionsDir, options.threadId);
        const latestPath = path.resolve(latest.rolloutFile);
        if (latestPath !== activeFile && latest.mtimeMs >= fs.statSync(activeFile).mtimeMs) {
          // 先把旧分片剩余未读尾部冲刷完，再切换新分片
          const tail = readIncrementalRange(activeFile, offset);
          if (tail.text) {
            offset = tail.newOffset;
            if (processEvents(parser.push(tail.text))) {
              return;
            }
          }
          if (processEvents(parser.flush())) {
            return;
          }

          activeFile = latestPath;
          offset = 0;
          parser = new RolloutJsonlParser();
          bindActiveFileWatchers();
        }
      } catch {
        // 分片切换探测失败时保持当前文件继续工作
      }
    };

    const drain = () => {
      if (settled) {
        return;
      }
      if (draining) {
        drainPending = true;
        return;
      }

      draining = true;
      try {
        do {
          drainPending = false;
          if (!fs.existsSync(activeFile)) {
            maybeSwitchSegment();
            continue;
          }
          const { text, newOffset } = readIncrementalRange(activeFile, offset);
          if (text) {
            offset = newOffset;
            if (processEvents(parser.push(text))) {
              return;
            }
          }
        } while (drainPending && !settled);
      } catch (err) {
        finish({
          status: 'error',
          error: `读取 rollout JSONL 失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        draining = false;
      }
    };

    const triggerDrain = () => {
      if (!settled) {
        drain();
      }
    };

    const onAbort = () => {
      finish({
        status: 'cancelled',
        lastAgentMessage: fallbackAssistantMessage,
        tokenUsage: latestUsage,
      });
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    // 尝试监听 sessions 根目录，捕获跨天/新建分片时出现在子目录的新文件（Windows / macOS 原生支持 recursive）
    if (fs.existsSync(options.sessionsDir)) {
      try {
        sessionsWatcher = fs.watch(
          options.sessionsDir,
          { persistent: true, recursive: true },
          (_eventType, filename) => {
            if (!filename) {
              return;
            }
            const base = path.basename(filename.toString());
            if (isRolloutFileForThread(base, options.threadId)) {
              maybeSwitchSegment();
              triggerDrain();
            }
          },
        );
        sessionsWatcher.on('error', () => {
          // 某些平台不支持 recursive，静默降级为父目录监听
        });
      } catch {
        sessionsWatcher = undefined;
      }
    }

    bindActiveFileWatchers();

    if (options.timeoutSec > 0) {
      timeoutTimer = setTimeout(() => {
        finish({
          status: 'timeout',
          error: `等待 Codex 会话回传超时（超过 ${options.timeoutSec} 秒）`,
          lastAgentMessage: fallbackAssistantMessage,
          tokenUsage: latestUsage,
        });
      }, options.timeoutSec * 1000);
      timeoutTimer.unref?.();
    }

    // 注册完所有原生 watcher 后立即执行一次增量读取，消除监听前落盘的竞态窗口
    drain();
  });
}
