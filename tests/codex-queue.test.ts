import { describe, expect, it } from 'vitest';
import { detectResumeWarning } from '../src/codex-queue.js';

describe('detectResumeWarning', () => {
  it('能够捕获 --resume 失败告警行并去重', () => {
    const warn = detectResumeWarning(
      'Queued message for thread 01a1\n',
      'Warning: failed to resume thread 01a1 on local daemon\nWarning: failed to resume thread 01a1 on local daemon\n',
    );
    expect(warn).toBe('Warning: failed to resume thread 01a1 on local daemon');

    const daemonWarn = detectResumeWarning('', 'local app-server daemon is not running');
    expect(daemonWarn).toBe('local app-server daemon is not running');
  });

  it('正常投递输出不会误报 resumeWarning', () => {
    const warn = detectResumeWarning('Queued message for thread 01a1 (resumed)', '');
    expect(warn).toBeUndefined();
  });
});
