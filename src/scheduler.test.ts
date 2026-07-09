import { describe, it, expect } from 'vitest';
import { getCronWindow, isTaskDue } from './scheduler.js';
import { Task } from './types.js';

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
