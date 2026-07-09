import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// vi.mock factories are hoisted above top-level const/let, so every mock these
// factories reference must be declared via vi.hoisted first.
const { getAllTasksMock, updateTaskMock, getTaskMock, logExecutionMock } = vi.hoisted(() => ({
  getAllTasksMock: vi.fn(),
  updateTaskMock: vi.fn(),
  getTaskMock: vi.fn(),
  logExecutionMock: vi.fn(),
}));

// A separate vi.hoisted call — same hoisting requirement, additive rather
// than touching the block above.
const { executePromptHeadlessMock, notifyApprovalTaskDueMock } = vi.hoisted(() => ({
  executePromptHeadlessMock: vi.fn(),
  notifyApprovalTaskDueMock: vi.fn(),
}));

vi.mock('./config.js', () => ({
  getAllTasks: getAllTasksMock,
  updateTask: updateTaskMock,
  getTask: getTaskMock,
  getPrepOutputPath: (id: string) => `/tmp/cronito-test/${id}.md`,
  getPrepOutputMetaPath: (id: string) => `/tmp/cronito-test/${id}.json`,
}));

vi.mock('./executor.js', async () => {
  const actual = await vi.importActual<typeof import('./executor.js')>('./executor.js');
  return {
    ...actual,
    logExecution: logExecutionMock,
    executePromptHeadless: executePromptHeadlessMock,
  };
});

vi.mock('./notifier.js', () => ({
  notifyApprovalTaskDue: notifyApprovalTaskDueMock,
}));

import fs from 'fs-extra';
import { Task } from './types.js';
import { DEFAULT_HEADLESS_MODEL, DEFAULT_HEADLESS_ALLOWED_TOOLS } from './executor.js';
import {
  getPendingApprovalTasks,
  completeApprovalTask,
  checkApprovalFallbacks,
  runHeadlessPrep,
  validateLiveSessionCron,
  parseDurationMs,
} from './approvalTasks.js';

function makeLiveTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'live-task',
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

// 2026-07-13 is a Monday, matching the '0 11 * * 1' cron above. Built with the
// local-time Date constructor (not a hardcoded UTC string) because cron-parser
// interprets cron fields in the machine's local timezone.
const MONDAY_11AM = new Date(2026, 6, 13, 11, 0, 0);
const WINDOW_KEY = MONDAY_11AM.toISOString();

describe('getPendingApprovalTasks', () => {
  beforeEach(() => {
    getAllTasksMock.mockReset();
    updateTaskMock.mockReset();
    fs.removeSync('/tmp/cronito-test');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns a due, unclaimed live-session task and stamps lastClaimedAt', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 0, 30)); // 30s after the Monday 11:00 window
    getAllTasksMock.mockResolvedValue([makeLiveTask()]);

    const pending = await getPendingApprovalTasks();

    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe('live-task');
    expect(pending[0].prompt).toBe('/can-i-tag-weekly');
    expect(updateTaskMock).toHaveBeenCalledWith('live-task', { lastClaimedAt: WINDOW_KEY });
  });

  it('does not return a task already claimed for the current window', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 0, 30));
    getAllTasksMock.mockResolvedValue([makeLiveTask({ lastClaimedAt: WINDOW_KEY })]);

    const pending = await getPendingApprovalTasks();

    expect(pending).toHaveLength(0);
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  it('ignores a plain shell task even if it were somehow due', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 0, 30));
    getAllTasksMock.mockResolvedValue([
      { ...makeLiveTask({}), requiresLiveSession: false, prompt: undefined },
    ]);

    const pending = await getPendingApprovalTasks();
    expect(pending).toHaveLength(0);
  });

  it('includes prepOutput when a matching prep run has already completed for this window', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 0, 30));
    getAllTasksMock.mockResolvedValue([makeLiveTask()]);

    fs.outputFileSync('/tmp/cronito-test/live-task.md', 'Verdict: GO for ui, admin.');
    fs.outputJsonSync('/tmp/cronito-test/live-task.json', {
      windowKey: WINDOW_KEY,
      generatedAt: new Date(2026, 6, 13, 11, 1, 0).toISOString(),
      status: 'success',
    });

    const pending = await getPendingApprovalTasks();

    expect(pending[0].prepOutput).toBe('Verdict: GO for ui, admin.');
  });
});

describe('completeApprovalTask', () => {
  beforeEach(() => {
    getTaskMock.mockReset();
    logExecutionMock.mockReset();
  });

  it('logs an ExecutionLog using the task name when the task still exists', async () => {
    getTaskMock.mockResolvedValue({ id: 'live-task', name: 'can-i-tag-weekly reminder' });

    await completeApprovalTask('live-task', 'success', 4200);

    expect(logExecutionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'live-task',
        taskName: 'can-i-tag-weekly reminder',
        status: 'success',
        duration: 4200,
      })
    );
  });

  it('falls back to the taskId as the name if the task was removed', async () => {
    getTaskMock.mockResolvedValue(undefined);

    await completeApprovalTask('gone-task', 'failure', 100, 'boom');

    expect(logExecutionMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'gone-task', taskName: 'gone-task', status: 'failure', error: 'boom' })
    );
  });
});

describe('runHeadlessPrep', () => {
  beforeEach(() => {
    executePromptHeadlessMock.mockReset();
    logExecutionMock.mockReset();
    fs.removeSync('/tmp/cronito-test');
  });

  it('writes prep output + meta and logs a success execution', async () => {
    executePromptHeadlessMock.mockResolvedValue({
      status: 'success',
      duration: 1234,
      stdout: 'Verdict: GO',
      stderr: '',
    });

    const task = makeLiveTask({ prepPrompt: 'compute the verdict, do not post' });
    await runHeadlessPrep(task, WINDOW_KEY);

    expect(fs.readFileSync('/tmp/cronito-test/live-task.md', 'utf-8')).toBe('Verdict: GO');
    expect(fs.readJsonSync('/tmp/cronito-test/live-task.json').windowKey).toBe(WINDOW_KEY);
    expect(logExecutionMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'live-task', taskName: 'can-i-tag-weekly reminder (prep)', status: 'success' })
    );
  });

  it('writes the failure reason and logs a failure execution when prep fails', async () => {
    executePromptHeadlessMock.mockResolvedValue({
      status: 'failure',
      duration: 500,
      stdout: '',
      stderr: 'network error',
      error: 'network error',
    });

    const task = makeLiveTask({ prepPrompt: 'compute the verdict, do not post' });
    await runHeadlessPrep(task, WINDOW_KEY);

    expect(fs.readFileSync('/tmp/cronito-test/live-task.md', 'utf-8')).toContain('network error');
    expect(logExecutionMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
  });
});

describe('checkApprovalFallbacks', () => {
  beforeEach(() => {
    getAllTasksMock.mockReset();
    updateTaskMock.mockReset();
    notifyApprovalTaskDueMock.mockReset();
    executePromptHeadlessMock.mockReset();
    executePromptHeadlessMock.mockResolvedValue({ status: 'success', duration: 1, stdout: '', stderr: '' });
    fs.removeSync('/tmp/cronito-test');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing inside the 2-minute grace window', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 1, 0)); // 1 minute overdue
    getAllTasksMock.mockResolvedValue([makeLiveTask()]);

    await checkApprovalFallbacks();

    expect(notifyApprovalTaskDueMock).not.toHaveBeenCalled();
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  it('notifies once past the grace window and stamps lastHandledWindow', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 3, 0)); // 3 minutes overdue
    getAllTasksMock.mockResolvedValue([makeLiveTask()]);

    await checkApprovalFallbacks();

    expect(notifyApprovalTaskDueMock).toHaveBeenCalledTimes(1);
    expect(updateTaskMock).toHaveBeenCalledWith('live-task', { lastHandledWindow: WINDOW_KEY });
  });

  it('does not re-notify a window already handled', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 4, 0));
    getAllTasksMock.mockResolvedValue([makeLiveTask({ lastHandledWindow: WINDOW_KEY })]);

    await checkApprovalFallbacks();

    expect(notifyApprovalTaskDueMock).not.toHaveBeenCalled();
  });

  it('does not notify or prep a window a live loop has already claimed', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 3, 0)); // 3 minutes overdue, past the grace window
    getAllTasksMock.mockResolvedValue([
      makeLiveTask({ lastClaimedAt: WINDOW_KEY, prepPrompt: 'compute the verdict, do not post' }),
    ]);

    await checkApprovalFallbacks();
    await new Promise((resolve) => setImmediate(resolve));

    expect(notifyApprovalTaskDueMock).not.toHaveBeenCalled();
    expect(executePromptHeadlessMock).not.toHaveBeenCalled();
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  it('kicks off headless prep when prepPrompt is set', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 3, 0));
    getAllTasksMock.mockResolvedValue([makeLiveTask({ prepPrompt: 'compute the verdict, do not post' })]);

    await checkApprovalFallbacks();
    // executePromptHeadless is called fire-and-forget; flush microtasks so the assertion is stable.
    await new Promise((resolve) => setImmediate(resolve));

    expect(executePromptHeadlessMock).toHaveBeenCalledWith(
      'compute the verdict, do not post',
      DEFAULT_HEADLESS_MODEL,
      DEFAULT_HEADLESS_ALLOWED_TOOLS,
      '/tmp'
    );
  });

  it('does not attempt prep when prepPrompt is unset', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 3, 0));
    getAllTasksMock.mockResolvedValue([makeLiveTask()]);

    await checkApprovalFallbacks();
    await new Promise((resolve) => setImmediate(resolve));

    expect(executePromptHeadlessMock).not.toHaveBeenCalled();
  });
});

describe('validateLiveSessionCron', () => {
  it('rejects a cron that fires more often than the grace window', () => {
    const result = validateLiveSessionCron('* * * * *'); // every minute, grace window is 2 minutes
    expect(result.valid).toBe(false);
  });

  it('accepts a cron with occurrences spaced further apart than the grace window', () => {
    const result = validateLiveSessionCron('0 11 * * 1');
    expect(result.valid).toBe(true);
  });

  it('rejects a cron spaced exactly at the grace window (zero-width valid window)', () => {
    // At the instant the 2-minute grace period expires, an exactly-2-minute
    // interval is simultaneously already superseded by the next occurrence —
    // there's no moment where the fallback could actually fire.
    const result = validateLiveSessionCron('*/2 * * * *');
    expect(result.valid).toBe(false);
  });
});

describe('parseDurationMs', () => {
  it('parses a numeric string', () => {
    expect(parseDurationMs('4200')).toBe(4200);
  });

  it('returns null for a non-numeric string instead of NaN', () => {
    // parseInt('abc', 10) is NaN, and JSON.stringify(NaN) silently becomes
    // null — a malformed --duration flag would otherwise corrupt the logged
    // ExecutionLog without ever raising an error.
    expect(parseDurationMs('abc')).toBeNull();
  });
});
