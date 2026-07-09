import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import { ExecutionLog } from './types.js';
import { getHistoryFile } from './config.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface ExecutionResult {
  status: 'success' | 'failure';
  duration: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export async function executeCommand(
  command: string,
  cwd: string = process.cwd()
): Promise<ExecutionResult> {
  const startTime = Date.now();

  try {
    // Validate that pwd exists
    if (!fs.existsSync(cwd)) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }

    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout: 3600000, // 1 hour timeout
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer
    });

    const duration = Date.now() - startTime;

    return {
      status: 'success',
      duration,
      stdout,
      stderr,
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);

    return {
      status: 'failure',
      duration,
      stdout: '',
      stderr: errorMessage,
      error: errorMessage,
    };
  }
}

const CRON_OAUTH_TOKEN_PATH = path.join(os.homedir(), '.claude', 'cron-oauth-token');

/**
 * `model`/`allowedTools` come from task config a user could set via `cronito
 * add`/`edit` — returning an argv array (for execFile, never a shell) means
 * there's no shell string to escape from in the first place, unlike a
 * hand-built `claude -p '${prompt}' --model ${model} ...` command string
 * would need.
 */
export function buildHeadlessPromptArgs(prompt: string, model: string, allowedTools: string): string[] {
  return ['-p', prompt, '--model', model, '--allowedTools', allowedTools];
}

/**
 * cron's own PATH is famously minimal (often just /usr/bin:/bin), so a
 * headless `claude -p` invocation fails with "command not found" if claude
 * lives somewhere cron never looks — e.g. ~/.local/bin, a common install
 * location. Prepends common global install dirs without hardcoding any
 * specific user's home directory.
 */
export function augmentPathForHeadlessClaude(existingPath: string | undefined): string {
  const extraDirs = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const currentDirs = existingPath ? existingPath.split(path.delimiter) : [];
  const merged = [...extraDirs, ...currentDirs].filter((dir, index, all) => dir && all.indexOf(dir) === index);
  return merged.join(path.delimiter);
}

export const DEFAULT_HEADLESS_MODEL = 'sonnet';
export const DEFAULT_HEADLESS_ALLOWED_TOOLS = 'Bash Read Grep Glob';

export async function executePromptHeadless(
  prompt: string,
  model: string = DEFAULT_HEADLESS_MODEL,
  allowedTools: string = DEFAULT_HEADLESS_ALLOWED_TOOLS,
  cwd: string = process.cwd()
): Promise<ExecutionResult> {
  const startTime = Date.now();

  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentPathForHeadlessClaude(process.env.PATH) };
  if (fs.existsSync(CRON_OAUTH_TOKEN_PATH)) {
    env.CLAUDE_CODE_OAUTH_TOKEN = fs.readFileSync(CRON_OAUTH_TOKEN_PATH, 'utf-8').trim();
  }

  try {
    const { stdout, stderr } = await execFileAsync('claude', buildHeadlessPromptArgs(prompt, model, allowedTools), {
      cwd,
      env,
      timeout: 3600000, // 1 hour timeout, matching executeCommand
      maxBuffer: 10 * 1024 * 1024,
    });

    return {
      status: 'success',
      duration: Date.now() - startTime,
      stdout,
      stderr,
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);

    return {
      status: 'failure',
      duration,
      stdout: '',
      stderr: errorMessage,
      error: errorMessage,
    };
  }
}

export async function logExecution(log: ExecutionLog): Promise<void> {
  const historyFile = getHistoryFile();
  const logLine = JSON.stringify(log) + '\n';
  fs.appendFileSync(historyFile, logLine);
}

export async function getExecutionHistory(
  taskId?: string,
  limit: number = 50
): Promise<ExecutionLog[]> {
  const historyFile = getHistoryFile();

  if (!fs.existsSync(historyFile)) {
    return [];
  }

  const lines = fs.readFileSync(historyFile, 'utf-8').split('\n').filter((l: string) => l);

  return lines
    .map((line: string) => {
      try {
        return JSON.parse(line) as ExecutionLog;
      } catch {
        return null;
      }
    })
    .filter((log): log is ExecutionLog => log !== null)
    .filter((log) => !taskId || log.taskId === taskId)
    .reverse()
    .slice(0, limit);
}
