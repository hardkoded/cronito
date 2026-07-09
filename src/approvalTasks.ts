import fs from 'fs-extra';
import { getAllTasks, updateTask, getTask, getPrepOutputPath, getPrepOutputMetaPath } from './config.js';
import { getCronWindow } from './scheduler.js';
import { logExecution } from './executor.js';
import { ExecutionLog } from './types.js';

export interface PendingApprovalTask {
  id: string;
  name: string;
  prompt: string;
  dueSince: string;
  prepOutput?: string;
}

export async function getPendingApprovalTasks(): Promise<PendingApprovalTask[]> {
  const tasks = await getAllTasks();
  const now = new Date();
  const pending: PendingApprovalTask[] = [];

  for (const task of tasks) {
    if (!task.enabled || !task.requiresLiveSession || !task.prompt) continue;

    const window = getCronWindow(task.cron, now);
    if (!window) continue;

    const windowKey = window.lastExpectedRun.toISOString();
    if (task.lastClaimedAt === windowKey) continue;
    if (now.getTime() >= window.nextExpectedRun.getTime()) continue; // superseded by a newer occurrence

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
