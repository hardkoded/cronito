import fs from 'fs-extra';
import { getAllTasks, updateTask, getTask, getPrepOutputPath, getPrepOutputMetaPath } from './config.js';
import { getCronWindow } from './scheduler.js';
import {
  executePromptHeadless,
  logExecution,
  DEFAULT_HEADLESS_MODEL,
  DEFAULT_HEADLESS_ALLOWED_TOOLS,
} from './executor.js';
import { notifyApprovalTaskDue } from './notifier.js';
import { ExecutionLog, Task } from './types.js';

const GRACE_WINDOW_MS = 2 * 60 * 1000;

export interface PendingApprovalTask {
  id: string;
  name: string;
  prompt: string;
  dueSince: string;
  prepOutput?: string;
}

/** The task's current cron window, or null if its cron is invalid or that window has already been superseded by a newer occurrence. */
function currentWindow(task: Task, now: Date) {
  const window = getCronWindow(task.cron, now);
  if (!window) return null;
  if (now.getTime() >= window.nextExpectedRun.getTime()) return null; // superseded by a newer occurrence
  return window;
}

/**
 * Claiming reads then writes config.json with no lock, so two concurrent
 * `cronito pending-approval-prompts` processes (e.g. two `/cronito start-loop`
 * sessions polling at once) can race and both claim the same task. Accepted
 * for now — the expected usage is one user, occasionally one loop; real
 * cross-process locking is a disproportionate fix for that.
 */
export async function getPendingApprovalTasks(): Promise<PendingApprovalTask[]> {
  const tasks = await getAllTasks();
  const now = new Date();
  const pending: PendingApprovalTask[] = [];

  for (const task of tasks) {
    if (!task.enabled || !task.requiresLiveSession || !task.prompt) continue;

    const window = currentWindow(task, now);
    if (!window) continue;

    const windowKey = window.lastExpectedRun.toISOString();
    if (task.lastClaimedAt === windowKey) continue;

    await updateTask(task.id, { lastClaimedAt: windowKey });

    pending.push({
      id: task.id,
      name: task.name,
      prompt: task.prompt,
      dueSince: windowKey,
      prepOutput: readPrepOutput(task.id, windowKey),
    });
  }

  return pending;
}

function readPrepOutput(taskId: string, windowKey: string): string | undefined {
  const metaPath = getPrepOutputMetaPath(taskId);
  const outputPath = getPrepOutputPath(taskId);
  if (!fs.existsSync(metaPath) || !fs.existsSync(outputPath)) return undefined;

  try {
    const meta = fs.readJsonSync(metaPath) as { windowKey: string };
    if (meta.windowKey !== windowKey) return undefined;
    return fs.readFileSync(outputPath, 'utf-8');
  } catch {
    return undefined;
  }
}

export async function completeApprovalTask(
  taskId: string,
  status: 'success' | 'failure',
  durationMs: number,
  error?: string
): Promise<void> {
  const task = await getTask(taskId);

  const log: ExecutionLog = {
    taskId,
    taskName: task?.name ?? taskId,
    timestamp: new Date().toISOString(),
    status,
    duration: durationMs,
    error,
  };

  await logExecution(log);
}

export async function runHeadlessPrep(task: Task, windowKey: string): Promise<void> {
  const startTime = Date.now();
  const result = await executePromptHeadless(
    task.prepPrompt!,
    task.prepModel ?? DEFAULT_HEADLESS_MODEL,
    task.prepAllowedTools ?? DEFAULT_HEADLESS_ALLOWED_TOOLS,
    task.pwd
  );

  fs.outputFileSync(
    getPrepOutputPath(task.id),
    result.status === 'success' ? result.stdout : `Prep run failed:\n${result.stderr}`
  );
  fs.outputJsonSync(getPrepOutputMetaPath(task.id), {
    windowKey,
    generatedAt: new Date().toISOString(),
    status: result.status,
  });

  await logExecution({
    taskId: task.id,
    taskName: `${task.name} (prep)`,
    timestamp: new Date().toISOString(),
    status: result.status,
    duration: Date.now() - startTime,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  });
}

/** parseInt('abc', 10) is NaN, and JSON.stringify(NaN) silently becomes null, so a malformed --duration flag would otherwise corrupt the logged ExecutionLog without ever raising an error. */
export function parseDurationMs(raw: string): number | null {
  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

export function validateLiveSessionCron(cron: string): { valid: boolean; error?: string } {
  const window = getCronWindow(cron);
  if (!window) return { valid: true }; // an invalid expression is validateCronExpression's job to report

  const intervalMs = window.nextExpectedRun.getTime() - window.lastExpectedRun.getTime();
  if (intervalMs <= GRACE_WINDOW_MS) {
    return {
      valid: false,
      error: `This cron fires more often than every ${GRACE_WINDOW_MS / 60000} minutes — a live-session task needs at least that long between occurrences, or an unclaimed one is superseded before its notification/prep fallback can run.`,
    };
  }
  return { valid: true };
}

export async function checkApprovalFallbacks(): Promise<void> {
  const tasks = await getAllTasks();
  const now = new Date();

  for (const task of tasks) {
    if (!task.enabled || !task.requiresLiveSession) continue;

    const window = currentWindow(task, now);
    if (!window) continue;

    const msSinceExpected = now.getTime() - window.lastExpectedRun.getTime();
    if (msSinceExpected < GRACE_WINDOW_MS) continue; // still inside the grace window

    const windowKey = window.lastExpectedRun.toISOString();
    if (task.lastHandledWindow === windowKey) continue;
    if (task.lastClaimedAt === windowKey) continue; // a live loop already has this one

    await updateTask(task.id, { lastHandledWindow: windowKey });
    await notifyApprovalTaskDue(task);

    if (task.prepPrompt) {
      void runHeadlessPrep(task, windowKey).catch(() => {
        // runHeadlessPrep already resolves internally via executePromptHeadless's
        // own try/catch; this only guards against an unexpected fs/log error so
        // one bad prep run can't throw out of the per-minute scheduler tick.
      });
    }
  }
}
