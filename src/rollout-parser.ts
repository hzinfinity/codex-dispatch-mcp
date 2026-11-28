import type { ParsedRolloutEvent, RolloutTokenUsage } from './types.js';

const MAX_SUMMARY_LENGTH = 220;

/**
 * 压缩空白字符并截断过长摘要
 */
function shorten(text: unknown, maxLen = MAX_SUMMARY_LENGTH): string {
  if (typeof text !== 'string') {
    return '';
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, maxLen - 3)}...`;
}

/**
 * 提取 response_item.payload.content 数组中的文本段落
 */
function extractContentText(content: unknown, expectedType: 'input_text' | 'output_text'): string {
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const chunk of content) {
    if (!chunk || typeof chunk !== 'object') {
      continue;
    }
    const item = chunk as Record<string, unknown>;
    if ((item.type === expectedType || typeof item.text === 'string') && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * 提取 token_count 事件中的用量结构
 */
function extractTokenUsage(raw: unknown): RolloutTokenUsage | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const info = raw as Record<string, unknown>;
  const target =
    (info.last_token_usage && typeof info.last_token_usage === 'object'
      ? (info.last_token_usage as Record<string, unknown>)
      : undefined) ??
    (info.total_token_usage && typeof info.total_token_usage === 'object'
      ? (info.total_token_usage as Record<string, unknown>)
      : undefined);

  if (!target) {
    return undefined;
  }

  const usage: RolloutTokenUsage = {};
  const keys: Array<keyof RolloutTokenUsage> = [
    'input_tokens',
    'cached_input_tokens',
    'output_tokens',
    'reasoning_output_tokens',
    'total_tokens',
  ];

  let hasAny = false;
  for (const key of keys) {
    if (typeof target[key] === 'number' && Number.isFinite(target[key])) {
      usage[key] = target[key] as number;
      hasAny = true;
    }
  }
  return hasAny ? usage : undefined;
}

/**
 * 解析单行 Codex Rollout JSONL 事件
 */
export function parseRolloutLine(rawLine: string): ParsedRolloutEvent | null {
  const line = rawLine.trim();
  if (!line) {
    return null;
  }

  let root: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    root = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const timestamp = typeof root.timestamp === 'string' ? root.timestamp : new Date().toISOString();
  const topType = typeof root.type === 'string' ? root.type : 'unknown';
  const payload =
    root.payload && typeof root.payload === 'object' && !Array.isArray(root.payload)
      ? (root.payload as Record<string, unknown>)
      : undefined;

  if (topType === 'session_meta' && payload) {
    const threadId =
      (typeof payload.id === 'string' && payload.id) ||
      (typeof payload.session_id === 'string' && payload.session_id) ||
      undefined;
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
    return {
      rawType: topType,
      eventKind: 'session_meta',
      threadId,
      cwd,
      summary: {
        timestamp,
        type: 'session_meta',
        summary: threadId ? `会话元数据 (${threadId})` : '会话元数据',
      },
    };
  }

  if (topType === 'event_msg' && payload) {
    const msgType = typeof payload.type === 'string' ? payload.type : 'unknown';
    const turnId =
      (typeof payload.turn_id === 'string' && payload.turn_id) ||
      (payload.turn_attribution &&
      typeof payload.turn_attribution === 'object' &&
      typeof (payload.turn_attribution as Record<string, unknown>).turn_id === 'string'
        ? ((payload.turn_attribution as Record<string, unknown>).turn_id as string)
        : undefined);
    const rootTurnId =
      (typeof payload.root_turn_id === 'string' && payload.root_turn_id) ||
      (payload.turn_attribution &&
      typeof payload.turn_attribution === 'object' &&
      typeof (payload.turn_attribution as Record<string, unknown>).root_turn_id === 'string'
        ? ((payload.turn_attribution as Record<string, unknown>).root_turn_id as string)
        : undefined);

    if (msgType === 'task_started') {
      return {
        rawType: `event_msg:${msgType}`,
        eventKind: 'task_started',
        turnId,
        rootTurnId,
        summary: {
          timestamp,
          type: 'task_started',
          turnId,
          summary: turnId ? `回合开始 (${turnId})` : '回合开始',
        },
      };
    }

    if (msgType === 'task_complete') {
      const lastAgentMessage =
        typeof payload.last_agent_message === 'string' ? payload.last_agent_message : undefined;
      const durationMs = typeof payload.duration_ms === 'number' ? payload.duration_ms : undefined;
      const timeToFirstTokenMs =
        typeof payload.time_to_first_token_ms === 'number' ? payload.time_to_first_token_ms : undefined;
      return {
        rawType: `event_msg:${msgType}`,
        eventKind: 'task_complete',
        turnId,
        rootTurnId,
        lastAgentMessage,
        durationMs,
        timeToFirstTokenMs,
        summary: {
          timestamp,
          type: 'task_complete',
          turnId,
          summary: lastAgentMessage
            ? `回合完成：${shorten(lastAgentMessage)}`
            : '回合完成',
        },
      };
    }

    if (msgType === 'turn_aborted') {
      const abortReason = typeof payload.reason === 'string' ? payload.reason : 'interrupted';
      const durationMs = typeof payload.duration_ms === 'number' ? payload.duration_ms : undefined;
      return {
        rawType: `event_msg:${msgType}`,
        eventKind: 'turn_aborted',
        turnId,
        rootTurnId,
        abortReason,
        durationMs,
        summary: {
          timestamp,
          type: 'turn_aborted',
          turnId,
          summary: `回合中断：${abortReason}`,
        },
      };
    }

    if (msgType === 'token_count') {
      const tokenUsage = extractTokenUsage(payload.info);
      return {
        rawType: `event_msg:${msgType}`,
        eventKind: 'token_count',
        tokenUsage,
        summary: {
          timestamp,
          type: 'token_count',
          summary:
            tokenUsage?.output_tokens !== undefined
              ? `Token 统计（输出 ${tokenUsage.output_tokens}）`
              : 'Token 统计更新',
        },
      };
    }

    if (msgType === 'item_completed') {
      const item =
        payload.item && typeof payload.item === 'object' ? (payload.item as Record<string, unknown>) : undefined;
      const itemType = typeof item?.type === 'string' ? item.type : 'unknown';

      let assistantMessageCandidate: string | undefined;
      let desc = `完成子项：${itemType}`;

      if (itemType === 'AgentMessage' && Array.isArray(item?.content)) {
        const text = extractContentText(item.content, 'output_text');
        if (text) {
          assistantMessageCandidate = text;
          desc = `生成回复：${shorten(text)}`;
        }
      } else if (itemType === 'CommandExecution' && typeof item?.command === 'string') {
        desc = `执行命令：${shorten(item.command, 140)}`;
      }

      return {
        rawType: `event_msg:${msgType}`,
        eventKind: 'item_completed',
        turnId,
        assistantMessageCandidate,
        summary: {
          timestamp,
          type: `item_completed:${itemType}`,
          turnId,
          summary: desc,
        },
      };
    }

    return {
      rawType: `event_msg:${msgType}`,
      eventKind: 'other',
      turnId,
      summary: {
        timestamp,
        type: msgType,
        turnId,
        summary: msgType,
      },
    };
  }

  if (topType === 'response_item' && payload) {
    const itemType = typeof payload.type === 'string' ? payload.type : '';
    const role = typeof payload.role === 'string' ? payload.role : '';
    if (itemType === 'message' && role === 'user') {
      const text = extractContentText(payload.content, 'input_text');
      return {
        rawType: 'response_item:user_message',
        eventKind: 'user_message',
        summary: {
          timestamp,
          type: 'user_message',
          summary: text ? `用户消息入队：${shorten(text)}` : '用户消息入队',
        },
      };
    }
    if (itemType === 'message' && role === 'assistant') {
      const text = extractContentText(payload.content, 'output_text');
      return {
        rawType: 'response_item:assistant_message',
        eventKind: 'assistant_message',
        assistantMessageCandidate: text || undefined,
        summary: {
          timestamp,
          type: 'assistant_message',
          summary: text ? `助手输出：${shorten(text)}` : '助手输出',
        },
      };
    }
  }

  return {
    rawType: topType,
    eventKind: 'other',
    summary: {
      timestamp,
      type: topType,
      summary: topType,
    },
  };
}

/**
 * 增量行缓冲解析器，安全处理分片读入时的半行截断
 */
export class RolloutJsonlParser {
  private buffer = '';

  push(chunk: string): ParsedRolloutEvent[] {
    this.buffer += chunk;
    const events: ParsedRolloutEvent[] = [];

    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      const parsed = parseRolloutLine(line);
      if (parsed) {
        events.push(parsed);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }

    return events;
  }

  flush(): ParsedRolloutEvent[] {
    if (!this.buffer.trim()) {
      this.buffer = '';
      return [];
    }
    const line = this.buffer;
    this.buffer = '';
    const parsed = parseRolloutLine(line);
    return parsed ? [parsed] : [];
  }

  reset(): void {
    this.buffer = '';
  }
}
