import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.mock factories are hoisted above top-level const/let, so execFileMock must
// be declared via vi.hoisted to be visible inside the factory below.
const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn((_cmd: string, _args: string[], callback: (err: Error | null) => void) => {
    callback(null);
  }),
}));

vi.mock('child_process', () => ({
  execFile: execFileMock,
}));

import { notifyApprovalTaskDue } from './notifier.js';
import { Task } from './types.js';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    name: 'can-i-tag-weekly reminder',
    command: '',
    cron: '0 11 * * 1',
    pwd: '/tmp',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    requiresLiveSession: true,
    prompt: '/can-i-tag-weekly',
    ...overrides,
  };
}

describe('notifyApprovalTaskDue', () => {
  beforeEach(() => {
    execFileMock.mockClear();
  });

  it('calls osascript with the task name and prompt on darwin', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });

    await notifyApprovalTaskDue(makeTask());

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = execFileMock.mock.calls[0];
    expect(cmd).toBe('osascript');
    expect(args.join(' ')).toContain('can-i-tag-weekly reminder');
    expect(args.join(' ')).toContain('/can-i-tag-weekly');

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('does not call osascript on non-darwin platforms', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    await notifyApprovalTaskDue(makeTask());

    expect(execFileMock).not.toHaveBeenCalled();

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });
});
