import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// vi.mock factories are hoisted above top-level const/let, so every mock these
// factories reference must be declared via vi.hoisted first.
const { getAllTasksMock, updateTaskMock, getTaskMock, logExecutionMock } = vi.hoisted(() => ({
  getAllTasksMock: vi.fn(),
  updateTaskMock: vi.fn(),
  getTaskMock: vi.fn(),
  logExecutionMock: vi.fn(),
}));

vi.mock('./config.js', () => ({
  getAllTasks: getAllTasksMock,
  updateTask: updateTaskMock,
  getTask: getTaskMock,
  getPrepOutputPath: (id: string) => `/tmp/cronito-test/${id}.md`,
  getPrepOutputMetaPath: (id: string) => `/tmp/cronito-test/${id}.json`,
}));

vi.mock('./executor.js', () => ({
  logExecution: logExecutionMock,
  executePromptHeadless: vi.fn(),
}));

import fs from 'fs-extra';
import { getPendingApprovalTasks, completeApprovalTask } from './approvalTasks.js';

function makeLiveTask(overrides: Record<string, unknown> = {}) {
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
