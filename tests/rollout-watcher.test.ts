import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { watchRolloutCompletion } from '../src/rollout-watcher.js';

const tempDirs: string[] = [];

function createSessionDirAndFile(threadId: string) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-watch-'));
  tempDirs.push(rootDir);
  const sessionsDir = path.join(rootDir, 'sessions');
  const dayDir = path.join(sessionsDir, '2026', '11', '27');
  fs.mkdirSync(dayDir, { recursive: true });

  const filePath = path.join(dayDir, `rollout-2026-11-27T14-00-00-${threadId}.jsonl`);
  const initLine = JSON.stringify({
    timestamp: '2026-11-27T06:00:00.000Z',
    type: 'session_meta',
    payload: { id: threadId, cwd: rootDir },
  });
  fs.writeFileSync(filePath, `${initLine}\n`, 'utf8');
  return { sessionsDir, dayDir, filePath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('watchRolloutCompletion (原生 fs.watch 零轮询)', () => {
  it('requireNewTurn=true 时跳过旧回合滞后 task_complete，捕获新回合后立即返回', async () => {
    const threadId = '01a1e52f-c896-7183-9d56-a275d04237c2';
    const { sessionsDir, filePath } = createSessionDirAndFile(threadId);
    const startOffset = fs.statSync(filePath).size;

    const watchPromise = watchRolloutCompletion({
      sessionsDir,
      threadId,
      filePath,
      startOffset,
      requireNewTurn: true,
      timeoutSec: 10,
    });

    // 先写入一个没有新 task_started 的滞后旧 task_complete（应被忽略）
    setTimeout(() => {
      fs.appendFileSync(
        filePath,
        JSON.stringify({
          timestamp: '2026-11-27T06:00:01.000Z',
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 'old-turn',
            last_agent_message: '旧回合残留消息',
          },
        }) + '\n',
        'utf8',
      );
    }, 30);

    // 随后写入新回合 task_started 与新回合 task_complete
    setTimeout(() => {
      fs.appendFileSync(
        filePath,
        [
          JSON.stringify({
            timestamp: '2026-11-27T06:00:02.000Z',
            type: 'event_msg',
            payload: { type: 'task_started', turn_id: 'new-turn', root_turn_id: 'new-turn' },
          }),
          JSON.stringify({
            timestamp: '2026-11-27T06:00:03.000Z',
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: 'new-turn',
              root_turn_id: 'new-turn',
              last_agent_message: '新回合回传成功',
              duration_ms: 1000,
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
    }, 90);

    const result = await watchPromise;
    expect(result.status).toBe('completed');
    expect(result.turnId).toBe('new-turn');
    expect(result.lastAgentMessage).toBe('新回合回传成功');
    expect(result.endOffset).toBeGreaterThan(startOffset);
  });

  it('当同一 threadId 生成新的 rollout 分片文件时能够自动切换监听并捕获结果', async () => {
    const threadId = '01a19c16-50f8-77d3-adc3-ea55814141f9';
    const { sessionsDir, dayDir, filePath } = createSessionDirAndFile(threadId);
    const startOffset = fs.statSync(filePath).size;

    const watchPromise = watchRolloutCompletion({
      sessionsDir,
      threadId,
      filePath,
      startOffset,
      requireNewTurn: true,
      timeoutSec: 10,
    });

    setTimeout(() => {
      const segmentFile = path.join(
        dayDir,
        `rollout-2026-11-27T14-05-00-${threadId}_01a2141a-f8d7-7d72-8c4a-72e59675df67.jsonl`,
      );
      fs.writeFileSync(
        segmentFile,
        [
          JSON.stringify({
            timestamp: '2026-11-27T06:05:00.000Z',
            type: 'session_meta',
            payload: { id: threadId },
          }),
          JSON.stringify({
            timestamp: '2026-11-27T06:05:01.000Z',
            type: 'event_msg',
            payload: { type: 'task_started', turn_id: 'seg-turn-1', root_turn_id: 'seg-turn-1' },
          }),
          JSON.stringify({
            timestamp: '2026-11-27T06:05:02.000Z',
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: 'seg-turn-1',
              root_turn_id: 'seg-turn-1',
              last_agent_message: '新分片回传成功',
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
    }, 60);

    const result = await watchPromise;
    expect(result.status).toBe('completed');
    expect(result.lastAgentMessage).toBe('新分片回传成功');
    expect(path.basename(result.rolloutFile)).toContain(`${threadId}_01a2141a`);
  });

  it('能够捕获 turn_aborted 并支持 AbortSignal 立即取消', async () => {
    const threadId = '01a1cec7-51db-7a81-8d89-305f7b0edf88';
    const { sessionsDir, filePath } = createSessionDirAndFile(threadId);
    const startOffset = fs.statSync(filePath).size;

    const ac = new AbortController();
    const cancelWatch = watchRolloutCompletion({
      sessionsDir,
      threadId,
      filePath,
      startOffset,
      requireNewTurn: true,
      timeoutSec: 10,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 30);
    const cancelledRes = await cancelWatch;
    expect(cancelledRes.status).toBe('cancelled');

    const abortWatch = watchRolloutCompletion({
      sessionsDir,
      threadId,
      filePath,
      startOffset,
      requireNewTurn: false,
      timeoutSec: 10,
    });
    setTimeout(() => {
      fs.appendFileSync(
        filePath,
        JSON.stringify({
          timestamp: '2026-11-27T06:06:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'turn_aborted',
            turn_id: 'turn-abort-1',
            reason: 'interrupted',
          },
        }) + '\n',
        'utf8',
      );
    }, 40);
    const abortedRes = await abortWatch;
    expect(abortedRes.status).toBe('aborted');
    expect(abortedRes.abortReason).toBe('interrupted');
  });
});
