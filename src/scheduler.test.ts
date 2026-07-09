import { describe, it, expect, vi, afterEach } from 'vitest';
import { getCronWindow, isTaskDue, getTasksThatShouldRun, getTaskMetrics } from './scheduler.js';
import { Task } from './types.js';

vi.mock('./config.js', () => ({
  getAllTasks: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
});

// cron-parser interprets cron fields in the machine's local timezone (no
// `utc`/`tz` option is set, matching this file's pre-existing behavior), so
// expected dates are built with the local-time Date constructor rather than
// hardcoded UTC ISO strings — both then agree regardless of the machine's TZ.

describe('getCronWindow', () => {
  it('returns the last and next occurrence for a daily cron', () => {
    const now = new Date(2026, 6, 9, 11, 0, 30); // 30s after an 11:00 local daily cron
    const window = getCronWindow('0 11 * * *', now);

    expect(window).not.toBeNull();
    expect(window!.lastExpectedRun.getTime()).toBe(new Date(2026, 6, 9, 11, 0, 0).getTime());
    expect(window!.nextExpectedRun.getTime()).toBe(new Date(2026, 6, 10, 11, 0, 0).getTime());
  });

  it('returns null for an invalid cron expression', () => {
    expect(getCronWindow('not a cron', new Date())).toBeNull();
  });
});

describe('isTaskDue', () => {
  function makeTask(cron: string): Task {
    return {
      id: 't1',
      name: 'test task',
      command: 'echo hi',
      cron,
      pwd: '/tmp',
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
  }

  it('is true within 60 seconds after the scheduled time', () => {
    const now = new Date(2026, 6, 9, 11, 0, 45);
    expect(isTaskDue(makeTask('0 11 * * *'), now)).toBe(true);
  });

  it('is false more than 60 seconds after the scheduled time', () => {
    const now = new Date(2026, 6, 9, 11, 2, 0);
    expect(isTaskDue(makeTask('0 11 * * *'), now)).toBe(false);
  });

  it('is false for an invalid cron expression', () => {
    expect(isTaskDue(makeTask('not a cron'), new Date())).toBe(false);
  });
});

describe('getTasksThatShouldRun', () => {
  it('excludes requiresLiveSession tasks even when due', async () => {
    const { getAllTasks } = await import('./config.js');
    // Local-time constructor, not a hardcoded UTC string — cron-parser interprets
    // cron fields in the machine's local timezone (see the note above).
    const now = new Date(2026, 6, 9, 11, 0, 30);
    vi.setSystemTime(now);

    (getAllTasks as any).mockResolvedValue([
      {
        id: 'shell-task',
        name: 'shell',
        command: 'echo hi',
        cron: '0 11 * * *',
        pwd: '/tmp',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'live-task',
        name: 'live',
        command: '',
        cron: '0 11 * * *',
        pwd: '/tmp',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        requiresLiveSession: true,
        prompt: '/some-skill',
      },
    ]);

    const due = await getTasksThatShouldRun();
    expect(due.map((t) => t.id)).toEqual(['shell-task']);
  });
});

describe('getTaskMetrics stall threshold', () => {
  it('does not flag a requiresLiveSession task as stalled after only 10 minutes', async () => {
    const { getAllTasks } = await import('./config.js');
    const now = new Date(2026, 6, 9, 11, 10, 0); // 10 minutes after a 11:00 local daily cron
    vi.setSystemTime(now);

    const task = {
      id: 'live-task',
      name: 'live',
      command: '',
      cron: '0 11 * * *',
      pwd: '/tmp',
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      requiresLiveSession: true,
      prompt: '/some-skill',
    };
    (getAllTasks as any).mockResolvedValue([task]);

    const metrics = await getTaskMetrics('live-task', []);
    expect(metrics.isStalled).toBe(false);
  });

  it('still flags a plain shell task as stalled after 10 minutes', async () => {
    const { getAllTasks } = await import('./config.js');
    const now = new Date(2026, 6, 9, 11, 10, 0);
    vi.setSystemTime(now);

    const task = {
      id: 'shell-task',
      name: 'shell',
      command: 'echo hi',
      cron: '0 11 * * *',
      pwd: '/tmp',
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    (getAllTasks as any).mockResolvedValue([task]);

    const metrics = await getTaskMetrics('shell-task', []);
    expect(metrics.isStalled).toBe(true);
  });
});
