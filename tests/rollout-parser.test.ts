import { describe, expect, it } from 'vitest';
import { parseRolloutLine, RolloutJsonlParser } from '../src/rollout-parser.js';

describe('RolloutJsonlParser', () => {
  it('能够解析真实 rollout JSONL 事件（session_meta / task_started / item_completed / token_count / task_complete）', () => {
    const parser = new RolloutJsonlParser();
    const lines = [
      JSON.stringify({
        timestamp: '2026-11-27T06:00:00.000Z',
        ordinal: 0,
        type: 'session_meta',
        payload: { id: '01a1e52f-c896-7183-9d56-a275d04237c2', cwd: 'E:\\Project\\demo' },
      }),
      JSON.stringify({
        timestamp: '2026-11-27T06:00:01.000Z',
        ordinal: 1,
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_attribution: {
            turn_id: 'turn-001',
            root_turn_id: 'turn-001',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-27T06:00:02.000Z',
        ordinal: 2,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 'turn-001',
          item: {
            type: 'AgentMessage',
            content: [{ type: 'output_text', text: '中间回复文本' }],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-27T06:00:03.000Z',
        ordinal: 3,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 120,
              cached_input_tokens: 80,
              output_tokens: 15,
              total_tokens: 135,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-27T06:00:04.000Z',
        ordinal: 4,
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          root_turn_id: 'turn-001',
          turn_id: 'turn-001',
          last_agent_message: '最终任务完成回复',
          duration_ms: 3200,
          time_to_first_token_ms: 410,
        },
      }),
    ].join('\n');

    // 模拟半包拆行读取
    const partA = lines.slice(0, 140);
    const partB = lines.slice(140) + '\n';
    const events = [...parser.push(partA), ...parser.push(partB), ...parser.flush()];

    expect(events).toHaveLength(5);
    expect(events[0].eventKind).toBe('session_meta');
    expect(events[0].threadId).toBe('01a1e52f-c896-7183-9d56-a275d04237c2');
    expect(events[0].cwd).toBe('E:\\Project\\demo');

    expect(events[1].eventKind).toBe('task_started');
    expect(events[1].turnId).toBe('turn-001');

    expect(events[2].eventKind).toBe('item_completed');
    expect(events[2].assistantMessageCandidate).toBe('中间回复文本');

    expect(events[3].eventKind).toBe('token_count');
    expect(events[3].tokenUsage).toEqual({
      input_tokens: 120,
      cached_input_tokens: 80,
      output_tokens: 15,
      total_tokens: 135,
    });

    expect(events[4].eventKind).toBe('task_complete');
    expect(events[4].lastAgentMessage).toBe('最终任务完成回复');
    expect(events[4].durationMs).toBe(3200);
    expect(events[4].timeToFirstTokenMs).toBe(410);
  });

  it('能够解析 turn_aborted 与 response_item 用户/助手消息', () => {
    const userEv = parseRolloutLine(
      JSON.stringify({
        timestamp: '2026-11-27T06:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '请检查测试' }],
        },
      }),
    );
    expect(userEv?.eventKind).toBe('user_message');
    expect(userEv?.summary.summary).toContain('请检查测试');

    const abortedEv = parseRolloutLine(
      JSON.stringify({
        timestamp: '2026-11-27T06:00:05.000Z',
        type: 'event_msg',
        payload: {
          type: 'turn_aborted',
          turn_id: 'turn-002',
          root_turn_id: 'turn-002',
          reason: 'interrupted',
          duration_ms: 900,
        },
      }),
    );
    expect(abortedEv?.eventKind).toBe('turn_aborted');
    expect(abortedEv?.abortReason).toBe('interrupted');
    expect(abortedEv?.turnId).toBe('turn-002');
  });
});
