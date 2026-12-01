import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionBridgeManager } from '../src/bridge-manager.js';
import type { BridgeConfig, ExecResumeHandle } from '../src/types.js';

const tempDirs: string[] = [];

function createMultiSessionTestEnv() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-mgr-'));
  tempDirs.push(rootDir);
  const sessionsDir = path.join(rootDir, 'sessions');
  const dayDir = path.join(sessionsDir, '2026', '11', '28');
  fs.mkdirSync(dayDir, { recursive: true });

  const workDirA = path.join(rootDir, 'wt-a');
  const workDirB = path.join(rootDir, 'wt-b');
  fs.mkdirSync(workDirA, { recursive: true });
  fs.mkdirSync(workDirB, { recursive: true });

  const threadA = '01a1e530-028b-7f60-ad42-6d8055899a4d';
  const threadB = '01a1e530-028b-7f60-ad42-6d8055899b5e';
  const rolloutA = path.join(dayDir, `rollout-2026-11-28T00-00-00-${threadA}.jsonl`);
  const rolloutB = path.join(dayDir, `rollout-2026-11-28T00-00-01-${threadB}.jsonl`);

  fs.writeFileSync(
    rolloutA,
    JSON.stringify({
      timestamp: '2026-11-27T16:00:00.000Z',
      type: 'session_meta',
      payload: { id: threadA, cwd: workDirA },
    }) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    rolloutB,
    JSON.stringify({
      timestamp: '2026-11-27T16:00:01.000Z',
      type: 'session_meta',
      payload: { id: threadB, cwd: workDirB },
    }) + '\n',
    'utf8',
  );

  const config: BridgeConfig = {
    codexHome: rootDir,
    sessionsDir,
    defaultTimeoutSec: 30,
    defaultWaitWindowSec: 15,
    defaultResume: true,
    defaultTransport: 'auto',
  };

  return { config, workDirA, workDirB, threadA, threadB, rolloutA, rolloutB, dayDir };
}

function appendTurnComplete(rolloutFile: string, turnId: string, reply: string, delayMs = 35): void {
  setTimeout(() => {
    fs.appendFileSync(
      rolloutFile,
      [
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: turnId, root_turn_id: turnId },
        }),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: turnId,
            root_turn_id: turnId,
            last_agent_message: reply,
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
  }, delayMs);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SessionBridgeManager', () => {
  it('能够列出会话、通过 codex queue 投递指令并通过原生文件监听返回结果', async () => {
    const { config, threadA, rolloutA, workDirA } = createMultiSessionTestEnv();

    const manager = new SessionBridgeManager(config, async (opts) => {
      appendTurnComplete(rolloutA, 't-100', `已收到并执行：${opts.message}`);
      return {
        ok: true,
        exitCode: 0,
        stdout: 'queued',
        stderr: '',
        commandSummary: `codex queue --thread ${opts.threadId}`,
      };
    });

    const sessions = manager.listSessions();
    expect(sessions.totalReturned).toBe(2);

    const sent = await manager.sendAndWatch({ threadId: threadA, message: '运行单测' });
    expect(sent.status).toBe('watching');
    expect(sent.transportUsed).toBe('queue');
    expect(sent.cwd).toBe(workDirA);

    const reply = await manager.waitReply({ watchId: sent.watchId });
    expect(reply.status).toBe('completed');
    expect(reply.lastAgentMessage).toBe('已收到并执行：运行单测');

    const statusView = manager.getWatchStatus(sent.watchId);
    expect(statusView.completed).toBe(true);
    expect(statusView.eventCount).toBeGreaterThanOrEqual(2);
  });

  it('并发场景下显式传入其他 threadId 绝不覆写已绑定的 defaultThreadId', async () => {
    const { config, threadA, threadB, rolloutB } = createMultiSessionTestEnv();

    const manager = new SessionBridgeManager(config, async (opts) => {
      appendTurnComplete(rolloutB, 't-b', `B完成：${opts.message}`);
      return {
        ok: true,
        exitCode: 0,
        stdout: 'queued',
        stderr: '',
        commandSummary: `codex queue --thread ${opts.threadId}`,
      };
    });

    manager.bindSession(threadA);
    expect(manager.bindSession().defaultThreadId).toBe(threadA);

    const sentB = await manager.sendAndWatch({ threadId: threadB, message: '并发任务B' });
    expect(sentB.threadId).toBe(threadB);
    // defaultThreadId 必须仍然保持为 threadA
    expect(manager.bindSession().defaultThreadId).toBe(threadA);

    const replyB = await manager.waitReply({ watchId: sentB.watchId });
    expect(replyB.lastAgentMessage).toBe('B完成：并发任务B');

    // 支持 clear 解除绑定
    const cleared = manager.bindSession(undefined, { clear: true });
    expect(cleared.bound).toBe(false);
  });

  it('支持 bindSession 默认绑定以及 waitWindowSec 到期后返回 watching 并在后续接力完成', async () => {
    const { config, threadA, rolloutA } = createMultiSessionTestEnv();

    const manager = new SessionBridgeManager(config, async (opts) => {
      appendTurnComplete(rolloutA, 't-200', `长任务接力完成：${opts.message}`, 1300);
      return {
        ok: true,
        exitCode: 0,
        stdout: 'queued',
        stderr: '',
        commandSummary: `codex queue --thread ${opts.threadId}`,
      };
    });

    manager.bindSession(threadA);
    const firstSlice = await manager.ask({
      message: '长耗时重构',
      waitWindowSec: 1,
    });
    expect(firstSlice.status).toBe('watching');
    expect(firstSlice.timedOutWaitWindow).toBe(true);

    const finalRes = await manager.waitReply({
      watchId: firstSlice.watchId,
      waitWindowSec: 5,
    });
    expect(finalRes.status).toBe('completed');
    expect(finalRes.lastAgentMessage).toBe('长任务接力完成：长耗时重构');
  });

  it('transport=auto 检测到 resumeWarning 时自动切换 exec_resume，strictResume=true 时直接拦截报错', async () => {
    const { config, threadA, rolloutA } = createMultiSessionTestEnv();
    const execCalls: string[] = [];

    const manager = new SessionBridgeManager(
      config,
      async (opts) => ({
        ok: true,
        exitCode: 0,
        stdout: '',
        stderr: 'Warning: failed to resume thread on local daemon',
        resumeWarning: 'Warning: failed to resume thread on local daemon',
        commandSummary: `codex queue --thread ${opts.threadId}`,
      }),
      undefined,
      undefined,
      (execOpts): ExecResumeHandle => {
        execCalls.push(execOpts.message);
        appendTurnComplete(rolloutA, `t-exec-${execCalls.length}`, `exec_resume完成：${execOpts.message}`);
        return {
          pid: 12345,
          completion: new Promise((resolve) => {
            setTimeout(() => resolve({ exitCode: 0, signal: null, stderr: '' }), 120);
          }),
          cancel: async () => {},
        };
      },
    );

    // strictResume=true 时必须拦截静默假成功
    await expect(
      manager.sendAndWatch({ threadId: threadA, message: '严格检查', strictResume: true }),
    ).rejects.toThrow('strict_resume');

    // auto 模式检测到 resumeWarning 后自动由 exec_resume 接管，并且记忆该会话后续直接走 exec_resume
    const res1 = await manager.ask({ threadId: threadA, message: '第一次自愈', waitWindowSec: 5 });
    expect(res1.status).toBe('completed');
    expect(res1.transportUsed).toBe('exec_resume');
    expect(res1.resumeWarning).toContain('failed to resume');
    expect(res1.lastAgentMessage).toBe('exec_resume完成：第一次自愈');

    // 第二次调用同一 threadId 直接走 exec_resume，不再重复调 queue
    const res2 = await manager.ask({ threadId: threadA, message: '第二次直连', waitWindowSec: 5 });
    expect(res2.status).toBe('completed');
    expect(res2.transportUsed).toBe('exec_resume');
    expect(res2.resumeWarning).toBeUndefined();
    expect(execCalls).toEqual(['第一次自愈', '第二次直连']);
  });

  it('createSession 自动建槽并沿用 cwd + exec_resume 驱动；支持 listWatches、子进程报错透出与取消清理', async () => {
    const { config, dayDir, workDirA } = createMultiSessionTestEnv();
    const createdThreadId = '01a21b94-fec4-7ed2-abbf-7161b9a09999';
    const createdRollout = path.join(dayDir, `rollout-2026-11-28T00-05-00-${createdThreadId}.jsonl`);
    let cancelledPid = false;
    const autoRenamedCalls: Array<{ threadId: string; name: string; cwd?: string }> = [];

    const manager = new SessionBridgeManager(
      config,
      async () => {
        throw new Error('createSession 创建的会话不应走 queue');
      },
      undefined,
      async (opts) => {
        fs.writeFileSync(
          createdRollout,
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: 'session_meta',
            payload: { id: createdThreadId, cwd: opts.cwd },
          }) + '\n',
          'utf8',
        );
        return {
          threadId: createdThreadId,
          name: opts.name,
          cwd: opts.cwd,
          projectCwd: opts.projectCwd,
          writableRoots: [opts.cwd],
          rolloutFile: createdRollout,
          initialReply: 'READY',
          source: opts.desktopVisible === false ? 'exec' : 'vscode',
          desktopVisible: opts.desktopVisible !== false,
          preferredTransport: 'exec_resume',
          bound: false,
        };
      },
      (execOpts): ExecResumeHandle => {
        expect(execOpts.cwd).toBe(workDirA);
        expect(execOpts.writableRoots).toEqual([workDirA]);
        if (execOpts.message === 'FAIL_NOW') {
          return {
            pid: 55501,
            completion: Promise.resolve({ exitCode: 1, signal: null, stderr: 'boom error' }),
            cancel: async () => {},
          };
        }
        return {
          pid: 55502,
          completion: new Promise(() => {}),
          cancel: async () => {
            cancelledPid = true;
          },
        };
      },
      undefined,
      async (threadId, name, cwd) => {
        autoRenamedCalls.push({ threadId, name, cwd });
      },
    );

    const created = await manager.createSession({ cwd: workDirA });
    expect(created.threadId).toBe(createdThreadId);
    expect(created.preferredTransport).toBe('exec_resume');

    // 不显式传 cwd 也应沿用建槽时的 workDirA；子进程报错应迅速结束并返回 error
    const failedRes = await manager.ask({ threadId: createdThreadId, message: 'FAIL_NOW', waitWindowSec: 5 });
    expect(failedRes.status).toBe('error');
    expect(failedRes.error).toContain('boom error');

    // 未命名会话首次收到真实任务时应自动触发一次补命名，第二次派单不再重复覆盖
    expect(autoRenamedCalls).toEqual([{ threadId: createdThreadId, name: 'FAIL_NOW', cwd: workDirA }]);

    // 取消监听时应同步清理 exec_resume 子进程
    const hangSent = await manager.sendAndWatch({ threadId: createdThreadId, message: 'HANG' });
    expect(autoRenamedCalls).toHaveLength(1);
    const listBefore = manager.listWatches();
    expect(listBefore.total).toBe(2);
    expect(listBefore.watchingCount).toBe(1);

    const cancelOut = await manager.cancelWatch(hangSent.watchId);
    expect(cancelOut.status).toBe('cancelled');
    expect(cancelledPid).toBe(true);
  });

  it('exclusiveDesktop=true 按 FIFO 串行排队，且不影响普通并发任务', async () => {
    const { config, threadA, threadB, rolloutA, rolloutB } = createMultiSessionTestEnv();
    const events: string[] = [];

    const manager = new SessionBridgeManager(
      config,
      async () => {
        throw new Error('不应走 queue');
      },
      undefined,
      undefined,
      (execOpts): ExecResumeHandle => {
        events.push(`${execOpts.message}:start`);
        const isA = execOpts.threadId === threadA;
        const targetRollout = isA ? rolloutA : rolloutB;
        const delayMs = execOpts.message === 'task1' ? 140 : 40;
        setTimeout(() => {
          events.push(`${execOpts.message}:end`);
          appendTurnComplete(targetRollout, `t-${execOpts.message}`, `done:${execOpts.message}`, 5);
        }, delayMs);
        return {
          pid: 60001,
          completion: new Promise((resolve) => {
            setTimeout(() => resolve({ exitCode: 0, signal: null, stderr: '' }), delayMs + 40);
          }),
          cancel: async () => {},
        };
      },
    );

    const task1 = await manager.sendAndWatch({
      threadId: threadA,
      message: 'task1',
      transport: 'exec_resume',
      exclusiveDesktop: true,
    });
    expect(task1.exclusiveDesktop).toBe(true);
    expect(task1.desktopLockState).toBe('held');
    expect(task1.desktopQueuePosition).toBe(0);

    const task2 = await manager.sendAndWatch({
      threadId: threadB,
      message: 'task2',
      transport: 'exec_resume',
      exclusiveDesktop: true,
    });
    expect(task2.exclusiveDesktop).toBe(true);
    expect(task2.desktopLockState).toBe('queued');
    expect(task2.desktopQueuePosition).toBe(1);

    // 普通非独占任务不应被阻塞，可立即并发执行并先完成
    const normalTask = await manager.sendAndWatch({
      threadId: threadB,
      message: 'normalTask',
      transport: 'exec_resume',
      exclusiveDesktop: false,
    });
    expect(normalTask.exclusiveDesktop).toBe(false);
    expect(normalTask.desktopLockState).toBe('none');

    const listDuring = manager.listWatches();
    expect(listDuring.desktopLockHolderWatchId).toBe(task1.watchId);
    expect(listDuring.desktopQueueLength).toBe(1);

    const [res1, res2, resNormal] = await Promise.all([
      manager.waitReply({ watchId: task1.watchId, waitWindowSec: 5 }),
      manager.waitReply({ watchId: task2.watchId, waitWindowSec: 5 }),
      manager.waitReply({ watchId: normalTask.watchId, waitWindowSec: 5 }),
    ]);

    expect(res1.status).toBe('completed');
    expect(res1.desktopLockState).toBe('released');
    expect(res2.status).toBe('completed');
    expect(res2.desktopLockState).toBe('released');
    expect(resNormal.status).toBe('completed');

    // task2 必须在 task1 结束后才启动；normalTask 在 task1 结束前即可完成
    expect(events.indexOf('task1:start')).toBe(0);
    expect(events.indexOf('normalTask:start')).toBe(1);
    expect(events.indexOf('task1:end')).toBeLessThan(events.indexOf('task2:start'));

    const listAfter = manager.listWatches();
    expect(listAfter.desktopLockHolderWatchId).toBeUndefined();
    expect(listAfter.desktopQueueLength).toBe(0);
  });

  it('exclusiveDesktop 排队中取消与持锁任务报错均能正确释放锁并推进后续任务', async () => {
    const { config, threadA, threadB, rolloutA, rolloutB } = createMultiSessionTestEnv();
    const started: string[] = [];

    const manager = new SessionBridgeManager(
      config,
      async () => {
        throw new Error('不应走 queue');
      },
      undefined,
      undefined,
      (execOpts): ExecResumeHandle => {
        started.push(execOpts.message);
        if (execOpts.message === 'failTask1') {
          return {
            pid: 61001,
            completion: new Promise((resolve) => {
              setTimeout(() => resolve({ exitCode: 1, signal: null, stderr: 'cua failed' }), 50);
            }),
            cancel: async () => {},
          };
        }
        const target = execOpts.threadId === threadA ? rolloutA : rolloutB;
        appendTurnComplete(target, `t-${execOpts.message}`, `ok:${execOpts.message}`, 40);
        return {
          pid: 61002,
          completion: new Promise((resolve) => {
            setTimeout(() => resolve({ exitCode: 0, signal: null, stderr: '' }), 80);
          }),
          cancel: async () => {},
        };
      },
    );

    const t1 = await manager.sendAndWatch({
      threadId: threadA,
      message: 'failTask1',
      transport: 'exec_resume',
      exclusiveDesktop: true,
    });
    const t2Cancel = await manager.sendAndWatch({
      threadId: threadB,
      message: 'cancelInQueue',
      transport: 'exec_resume',
      exclusiveDesktop: true,
    });
    const t3 = await manager.sendAndWatch({
      threadId: threadB,
      message: 'task3',
      transport: 'exec_resume',
      exclusiveDesktop: true,
    });

    expect(t2Cancel.desktopLockState).toBe('queued');
    expect(t3.desktopQueuePosition).toBe(2);

    const cancelOut = await manager.cancelWatch(t2Cancel.watchId);
    expect(cancelOut.status).toBe('cancelled');
    expect(cancelOut.changed).toBe(true);

    const [r1, r2, r3] = await Promise.all([
      manager.waitReply({ watchId: t1.watchId, waitWindowSec: 5 }),
      manager.waitReply({ watchId: t2Cancel.watchId, waitWindowSec: 5 }),
      manager.waitReply({ watchId: t3.watchId, waitWindowSec: 5 }),
    ]);

    expect(r1.status).toBe('error');
    expect(r1.desktopLockState).toBe('released');
    expect(r2.status).toBe('cancelled');
    expect(r3.status).toBe('completed');
    expect(r3.lastAgentMessage).toBe('ok:task3');
    expect(started).toEqual(['failTask1', 'task3']);
    expect(manager.listWatches().desktopLockHolderWatchId).toBeUndefined();
    expect(manager.listWatches().desktopQueueLength).toBe(0);
  });

  it('archiveSession 归档前自动取消活跃监听并解绑默认会话，支持 unarchive 恢复', async () => {
    const { config, threadA, threadB } = createMultiSessionTestEnv();
    const calls: Array<{ threadId: string; unarchive?: boolean }> = [];
    let cancelledChild = false;

    const manager = new SessionBridgeManager(
      config,
      async () => {
        throw new Error('不应走 queue');
      },
      undefined,
      undefined,
      (): ExecResumeHandle => ({
        pid: 62001,
        completion: new Promise(() => {}),
        cancel: async () => {
          cancelledChild = true;
        },
      }),
      async (opts) => {
        calls.push({ threadId: opts.threadId, unarchive: opts.unarchive });
        return {
          threadId: opts.threadId,
          action: opts.unarchive ? 'unarchive' : 'archive',
          archived: !opts.unarchive,
          attempts: 1,
        };
      },
    );

    manager.bindSession(threadA);
    const activeWatch = await manager.sendAndWatch({
      threadId: threadA,
      message: 'long-running',
      transport: 'exec_resume',
    });
    expect(manager.listWatches().watchingCount).toBe(1);

    const archiveRes = await manager.archiveSession();
    expect(archiveRes.threadId).toBe(threadA);
    expect(archiveRes.action).toBe('archive');
    expect(archiveRes.archived).toBe(true);
    expect(archiveRes.cancelledWatchIds).toEqual([activeWatch.watchId]);
    expect(archiveRes.unboundDefault).toBe(true);
    expect(cancelledChild).toBe(true);
    expect(manager.listWatches().watchingCount).toBe(0);
    expect(manager.bindSession().bound).toBe(false);

    const unarchiveRes = await manager.archiveSession({ threadId: threadB, unarchive: true });
    expect(unarchiveRes.threadId).toBe(threadB);
    expect(unarchiveRes.action).toBe('unarchive');
    expect(unarchiveRes.archived).toBe(false);
    expect(unarchiveRes.cancelledWatchIds).toEqual([]);
    expect(calls).toEqual([
      { threadId: threadA, unarchive: false },
      { threadId: threadB, unarchive: true },
    ]);
  });
});
