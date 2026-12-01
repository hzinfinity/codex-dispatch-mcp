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
});
