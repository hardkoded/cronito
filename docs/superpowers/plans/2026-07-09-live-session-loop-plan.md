# Live-Session Loop for Approval-Needed Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a cronito task mark itself `requiresLiveSession: true` so it can only be run inside a live `/cronito start-loop` Claude Code session (which can ask the user for approval mid-flow), with an optional headless `claude -p` prep pass and a macOS-notification fallback when no loop is around.

**Architecture:** `cronito` (generic OSS CLI) gains new `Task` fields, a new `approvalTasks.ts` module (claim/complete/notify/prep logic reusing the existing cron-matching primitives), and two new CLI commands (`pending-approval-prompts`, `complete`) that are a passive, polled data layer — no daemon, no new IPC. `hardkoded-skills`' `cronito` SKILL.md gains the `/cronito start-loop` instructions, which drive the loop using the harness's own `ScheduleWakeup` primitive (same mechanism `/loop` uses) rather than any new binary.

**Tech Stack:** TypeScript (ES2022, NodeNext modules, strict), commander, inquirer, fs-extra, cron-parser, dayjs, chalk, vitest (new).

**Spec:** `docs/superpowers/specs/2026-07-09-live-session-loop-design.md`

## Global Constraints

- cronito is ESM (`"type": "module"` in `package.json`) — all relative imports use `.js` extensions even in `.ts` source, per existing files.
- `tsconfig.json` has `strict`, `noUnusedLocals`, `noUnusedParameters` — every new file must satisfy these (the `npm run build` script runs `tsc` first).
- No existing test runner. This plan adds `vitest` as the first new devDependency (Task 1) and every subsequent task's tests use it.
- Never let `prompt` (the live-session instruction) be reused unattended for the headless prep path — prep must use the separate, explicitly non-gated `prepPrompt` field (spec: "Rejected alternatives").
- Headless prep is fire-and-forget from the per-minute scheduler tick (must not block it), but the underlying function must remain independently awaitable so it stays unit-testable (spec: "Headless prep fallback").
- v1 touches only `can-i-tag-weekly-reminder` as the proving task — do not migrate `daily-downstream-prs`, `prod-error-triage`, `pr-chains-check`, or `prod-log-watch` in this plan.

---

### Task 1: Add vitest and extract a shared cron-window helper in `scheduler.ts`

**Addendum (discovered while finishing Task 12's build verification):** `npm run build` runs `tsc`, whose `outDir` (`typecheck-out/`) recompiles every `src/**/*.ts` file — including test files — into `.js`. Without a vitest config excluding that directory, vitest's default discovery picks up both the `.test.ts` sources and their compiled `typecheck-out/*.test.js` duplicates and runs every test twice. Fixed by adding `vitest.config.ts` at the repo root:

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    exclude: ['node_modules/**', 'dist/**', 'typecheck-out/**'],
  },
});
```

**Files:**
- Modify: `package.json`
- Modify: `src/scheduler.ts:1-27`
- Create: `src/scheduler.test.ts`
- Create: `vitest.config.ts` (see addendum above)

**Interfaces:**
- Produces: `getCronWindow(cron: string, now?: Date): { lastExpectedRun: Date; nextExpectedRun: Date } | null` — exported from `scheduler.ts`. `nextExpectedRun` is the occurrence immediately after `lastExpectedRun` (not after `now`) — this is what later tasks use to detect a due window has been superseded by a newer occurrence.
- Produces: `isTaskDue(task: Task, now?: Date): boolean` — exported from `scheduler.ts`, true iff `now` is within 60 seconds after `lastExpectedRun`.

Both `daily-downstream-prs`-style stall detection (existing `checkIfStalled`/`calculateStalledTime`) and the new approval-task logic need "when was this cron last/next due" — today that's three separate inline `parser.parseExpression(task.cron).prev().toDate()` call sites. This task extracts one shared, tested helper before adding more call sites in later tasks.

- [ ] **Step 1: Add vitest as a devDependency and a test script**

Run:
```bash
cd /Users/dario/Code/hardkoded/cronito
npm install --save-dev vitest
```

Edit `package.json` — add a `test` script:

```json
  "scripts": {
    "build": "tsc && node esbuild.config.js",
    "dev": "node --loader ts-node/esm src/cli.ts",
    "test": "vitest run"
  },
```

- [ ] **Step 2: Write the failing test for `getCronWindow` and `isTaskDue`**

Create `src/scheduler.test.ts`:

```ts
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
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx vitest run src/scheduler.test.ts`
Expected: FAIL — `getCronWindow`/`isTaskDue` are not exported yet (`SyntaxError` or `undefined is not a function`).

- [ ] **Step 4: Implement `getCronWindow` and `isTaskDue`, and use them in `getTasksThatShouldRun`**

Replace `src/scheduler.ts` lines 1-27 (the imports through the end of the current `getTasksThatShouldRun`) with:

```ts
import parser from 'cron-parser';
import dayjs from 'dayjs';
import { getAllTasks } from './config.js';
import { executeCommand, logExecution } from './executor.js';
import { notifyTaskResult } from './notifier.js';
import { Task, ExecutionLog } from './types.js';

export interface CronWindow {
  lastExpectedRun: Date;
  nextExpectedRun: Date;
}

export function getCronWindow(cron: string, now: Date = new Date()): CronWindow | null {
  try {
    const lastExpectedRun = parser.parseExpression(cron, { currentDate: now }).prev().toDate();
    const nextExpectedRun = parser
      .parseExpression(cron, { currentDate: lastExpectedRun })
      .next()
      .toDate();
    return { lastExpectedRun, nextExpectedRun };
  } catch {
    return null;
  }
}

export function isTaskDue(task: Task, now: Date = new Date()): boolean {
  const window = getCronWindow(task.cron, now);
  if (!window) return false;

  const timeSincePrevRun = now.getTime() - window.lastExpectedRun.getTime();
  return timeSincePrevRun >= 0 && timeSincePrevRun < 60000; // within 1 minute
}

export async function getTasksThatShouldRun(): Promise<Task[]> {
  const tasks = await getAllTasks();
  const now = new Date();

  return tasks.filter((task) => {
    if (!task.enabled) return false;
    return isTaskDue(task, now);
  });
}
```

Leave everything below the original `getTasksThatShouldRun` (starting at `getNextRun`) untouched for this step.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run src/scheduler.test.ts`
Expected: PASS (5 tests)

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json src/scheduler.ts src/scheduler.test.ts
git commit -m "Add vitest; extract getCronWindow/isTaskDue helpers in scheduler.ts"
```

---

### Task 2: Add new `Task` fields for live-session tasks

**Files:**
- Modify: `src/types.ts:1-20`

**Interfaces:**
- Produces: `Task.requiresLiveSession?: boolean`, `Task.prompt?: string`, `Task.prepPrompt?: string`, `Task.prepModel?: string`, `Task.prepAllowedTools?: string`, `Task.lastClaimedAt?: string`, `Task.lastHandledWindow?: string` — consumed by every later task in this plan.

No behavior changes yet — this task only extends the type so later tasks compile. No test needed (a plain interface addition — `tsc` compiling cleanly across the whole project in later tasks is the check).

- [ ] **Step 1: Add the fields**

Replace `src/types.ts` lines 1-20 with:

```ts
export interface Task {
  id: string;
  name: string;
  command: string;
  cron: string;
  pwd: string;
  enabled: boolean;
  tags?: string[];
  /** Post a macOS notification when this task fails. Defaults to true (opt-out). */
  notifyOnFailure?: boolean;
  /** Post a macOS notification when this task succeeds. Defaults to false (opt-in). */
  notifyOnSuccess?: boolean;
  createdAt: string;
  lastRun?: {
    timestamp: string;
    status: 'success' | 'failure';
    duration: number;
    error?: string;
  };
  /**
   * When true, this task cannot run headlessly via cron — it can only be
   * claimed and run inside a live `/cronito start-loop` Claude Code session
   * (see `prompt`), with an optional headless prep pass (see `prepPrompt`).
   */
  requiresLiveSession?: boolean;
  /** Slash-command or natural-language instruction to run inside a live Claude Code session. Required when `requiresLiveSession` is true. */
  prompt?: string;
  /**
   * Explicitly non-gated variant of `prompt`, safe to run unattended via
   * `claude -p` to prep ahead of the live approval step. Must not take the
   * gated action itself (e.g. must not post/approve/merge on its own).
   */
  prepPrompt?: string;
  /** Model for the headless prep run. Defaults to 'sonnet'. */
  prepModel?: string;
  /** --allowedTools value for the headless prep run. Defaults to a minimal read-only set. */
  prepAllowedTools?: string;
  /** ISO timestamp of the cron occurrence (lastExpectedRun) most recently claimed by a live loop. Prevents double-claiming the same due window. */
  lastClaimedAt?: string;
  /** ISO timestamp of the cron occurrence most recently handled by the grace-window fallback (notification + optional prep). Prevents re-notifying every tick while a window remains unclaimed. */
  lastHandledWindow?: string;
}
```

- [ ] **Step 2: Verify the project still type-checks**

Run: `npx tsc --noEmit`
Expected: no errors (purely additive optional fields).

- [ ] **Step 3: Commit**

```bash
git add src/types.ts
git commit -m "Add requiresLiveSession/prompt/prep* fields to Task"
```

---

### Task 3: Skip `requiresLiveSession` tasks in the headless scheduler path

**Files:**
- Modify: `src/scheduler.ts` (the `getTasksThatShouldRun` filter added in Task 1)
- Modify: `src/scheduler.test.ts`

**Interfaces:**
- Consumes: `isTaskDue` (Task 1), `Task.requiresLiveSession` (Task 2).

- [ ] **Step 1: Write the failing test**

Add to `src/scheduler.test.ts` (new `describe` block, alongside the existing ones):

```ts
import { getTasksThatShouldRun } from './scheduler.js';

vi.mock('./config.js', () => ({
  getAllTasks: vi.fn(),
}));

describe('getTasksThatShouldRun', () => {
  it('excludes requiresLiveSession tasks even when due', async () => {
    const { getAllTasks } = await import('./config.js');
    // Local-time constructor, not a hardcoded UTC string — cron-parser interprets
    // cron fields in the machine's local timezone (see Task 1's note), so a
    // hardcoded 'Z' string only matches on UTC machines.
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
```

Add `import { vi } from 'vitest';` to the top import line (change `import { describe, it, expect } from 'vitest';` to `import { describe, it, expect, vi } from 'vitest';`), and add `vi.useRealTimers()` is not needed since the file has no other system-time mocking — but to keep tests isolated, add an `afterEach(() => vi.useRealTimers())` at the top of the file (after imports):

```ts
import { afterEach } from 'vitest';
afterEach(() => {
  vi.useRealTimers();
});
```

(Merge this single `afterEach` in once, not once per `describe` block.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/scheduler.test.ts`
Expected: FAIL — `live-task` is still included, because `getTasksThatShouldRun` doesn't check `requiresLiveSession` yet.

- [ ] **Step 3: Implement the exclusion**

In `src/scheduler.ts`, update `getTasksThatShouldRun` (written in Task 1) to:

```ts
export async function getTasksThatShouldRun(): Promise<Task[]> {
  const tasks = await getAllTasks();
  const now = new Date();

  return tasks.filter((task) => {
    if (!task.enabled) return false;
    if (task.requiresLiveSession) return false;
    return isTaskDue(task, now);
  });
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/scheduler.test.ts`
Expected: PASS (all tests, including the new one)

- [ ] **Step 5: Commit**

```bash
git add src/scheduler.ts src/scheduler.test.ts
git commit -m "Exclude requiresLiveSession tasks from the headless cron path"
```

---

### Task 4: Use a longer stall threshold for `requiresLiveSession` tasks

**Files:**
- Modify: `src/scheduler.ts` (`checkIfStalled`, `calculateStalledTime`)
- Modify: `src/scheduler.test.ts`

**Interfaces:**
- Consumes: `getCronWindow` (Task 1), `Task.requiresLiveSession` (Task 2).

Today `checkIfStalled` flags any task "stalled" if it's more than 5 minutes overdue with no matching log — reasonable for cron-driven shell tasks, but a `requiresLiveSession` task is *expected* to sit unclaimed for a while (it's waiting on a human). Without this change, `cronito health`/`dashboard` will red-flag `can-i-tag-weekly` as "stalled" within 5 minutes of every single occurrence, which is noise, not signal — we saw this exact false-alarm pattern earlier when auditing cronito's own health output.

- [ ] **Step 1: Write the failing test**

Add to `src/scheduler.test.ts`:

```ts
import { getTaskMetrics } from './scheduler.js';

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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/scheduler.test.ts`
Expected: FAIL — the first new test fails because `checkIfStalled` currently uses a flat 5-minute threshold regardless of `requiresLiveSession`.

- [ ] **Step 3: Implement the threshold split**

In `src/scheduler.ts`, replace the existing `checkIfStalled` and `calculateStalledTime` functions with:

```ts
function checkIfStalled(task: Task, lastRun?: any): boolean {
  const window = getCronWindow(task.cron);
  if (!window) return false;

  const now = new Date();
  const timeSinceExpected = now.getTime() - window.lastExpectedRun.getTime();
  const staleThreshold = task.requiresLiveSession ? 24 * 60 * 60 * 1000 : 5 * 60 * 1000;

  if (timeSinceExpected > staleThreshold) {
    if (!lastRun || new Date(lastRun.timestamp).getTime() < window.lastExpectedRun.getTime()) {
      return true;
    }
  }
  return false;
}

function calculateStalledTime(task: Task): string {
  const window = getCronWindow(task.cron);
  if (!window) return 'unknown';

  const now = new Date();
  const stalledMs = now.getTime() - window.lastExpectedRun.getTime();

  const minutes = Math.floor(stalledMs / 60000);
  const hours = Math.floor(stalledMs / 3600000);

  if (hours > 0) return `${hours} hour${hours !== 1 ? 's' : ''} ${minutes % 60} min`;
  return `${minutes} minute${minutes !== 1 ? 's' : ''}`;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/scheduler.test.ts`
Expected: PASS (all tests)

- [ ] **Step 5: Commit**

```bash
git add src/scheduler.ts src/scheduler.test.ts
git commit -m "Give requiresLiveSession tasks a 24h stall threshold instead of 5min"
```

---

### Task 5: Prep-output file path helpers in `config.ts`

**Files:**
- Modify: `src/config.ts`
- Create: `src/config.test.ts`

**Interfaces:**
- Produces: `getPrepOutputPath(taskId: string): string`, `getPrepOutputMetaPath(taskId: string): string` — consumed by Task 9 (`approvalTasks.ts`).

- [ ] **Step 1: Write the failing test**

Create `src/config.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import path from 'path';
import os from 'os';
import { getPrepOutputPath, getPrepOutputMetaPath } from './config.js';

describe('prep output paths', () => {
  const expectedDir = path.join(os.homedir(), '.cronito', 'prep-output');

  it('builds a .md path for a task id', () => {
    expect(getPrepOutputPath('abc123')).toBe(path.join(expectedDir, 'abc123.md'));
  });

  it('builds a .json meta path for a task id', () => {
    expect(getPrepOutputMetaPath('abc123')).toBe(path.join(expectedDir, 'abc123.json'));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/config.test.ts`
Expected: FAIL — `getPrepOutputPath`/`getPrepOutputMetaPath` are not exported yet.

- [ ] **Step 3: Implement the helpers**

In `src/config.ts`, add after the existing `CONFIG_DIR`/`CONFIG_FILE`/`HISTORY_FILE`/`STATE_FILE` declarations:

```ts
const PREP_OUTPUT_DIR = path.join(CONFIG_DIR, 'prep-output');
```

And add these exported functions alongside the existing `getHistoryFile`/`getStateFile`:

```ts
export function getPrepOutputPath(taskId: string): string {
  return path.join(PREP_OUTPUT_DIR, `${taskId}.md`);
}

export function getPrepOutputMetaPath(taskId: string): string {
  return path.join(PREP_OUTPUT_DIR, `${taskId}.json`);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/config.test.ts`
Expected: PASS (2 tests)

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/config.test.ts
git commit -m "Add prep-output path helpers to config.ts"
```

---

### Task 6: `executePromptHeadless` in `executor.ts`

**Addendum (found in deep-review, Joe's security pass):** the original design below built a shell command *string* (`exec`) with `prompt` escaped but `model`/`allowedTools` interpolated unescaped — both come from task config a user sets via `cronito add`/`edit`, so a value containing a stray `"` or `;` could break out of the quoting and inject shell syntax. Fixed by using `execFile` with an argv array instead of `exec` with a built string: `buildHeadlessPromptCommand(...): string` became `buildHeadlessPromptArgs(prompt, model, allowedTools): string[]` (`['-p', prompt, '--model', model, '--allowedTools', allowedTools]`), passed directly to `execFile('claude', args, {...})`. No shell is invoked, so there's no escaping surface at all — simpler and strictly safer than escaping three values by hand.

**Files:**
- Modify: `src/executor.ts`
- Create: `src/executor.test.ts`

**Interfaces:**
- Produces: `buildHeadlessPromptArgs(prompt: string, model: string, allowedTools: string): string[]`, `executePromptHeadless(prompt: string, model?: string, allowedTools?: string, cwd?: string): Promise<ExecutionResult>` — consumed by Task 9 (`approvalTasks.ts`).
- Consumes: existing `ExecutionResult` interface (already in `executor.ts`).

This mirrors what mabl's bash wrapper scripts already do by hand (export a long-lived OAuth token because cron can't reach the keychain session, then spawn `claude -p`), but natively inside cronito instead of a bespoke script per task.

- [ ] **Step 1: Write the failing test for command building (the part that's safe/fast to unit test without touching a real shell or the network)**

Create `src/executor.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { buildHeadlessPromptCommand } from './executor.js';

describe('buildHeadlessPromptCommand', () => {
  it('wraps the prompt in single quotes with model and allowedTools flags', () => {
    const command = buildHeadlessPromptCommand('say hi', 'sonnet', 'Bash Read');
    expect(command).toBe(`claude -p 'say hi' --model sonnet --allowedTools "Bash Read"`);
  });

  it('escapes embedded single quotes in the prompt', () => {
    const command = buildHeadlessPromptCommand("it's due", 'sonnet', 'Bash Read');
    expect(command).toBe(`claude -p 'it'\\''s due' --model sonnet --allowedTools "Bash Read"`);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/executor.test.ts`
Expected: FAIL — `buildHeadlessPromptCommand` is not exported yet.

- [ ] **Step 3: Implement `buildHeadlessPromptCommand` and `executePromptHeadless`**

In `src/executor.ts`, add `import os from 'os';` and `import path from 'path';` to the top imports (alongside the existing `child_process`/`util`/`fs-extra` imports), then add these exports after the existing `executeCommand` function:

```ts
const CRON_OAUTH_TOKEN_PATH = path.join(os.homedir(), '.claude', 'cron-oauth-token');

export function buildHeadlessPromptCommand(prompt: string, model: string, allowedTools: string): string {
  const escapedPrompt = prompt.replace(/'/g, `'\\''`);
  return `claude -p '${escapedPrompt}' --model ${model} --allowedTools "${allowedTools}"`;
}

export async function executePromptHeadless(
  prompt: string,
  model: string = 'sonnet',
  allowedTools: string = 'Bash Read Grep Glob',
  cwd: string = process.cwd()
): Promise<ExecutionResult> {
  const startTime = Date.now();

  const env = { ...process.env };
  if (fs.existsSync(CRON_OAUTH_TOKEN_PATH)) {
    env.CLAUDE_CODE_OAUTH_TOKEN = fs.readFileSync(CRON_OAUTH_TOKEN_PATH, 'utf-8').trim();
  }

  try {
    const { stdout, stderr } = await execAsync(buildHeadlessPromptCommand(prompt, model, allowedTools), {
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/executor.test.ts`
Expected: PASS (2 tests)

- [ ] **Step 5: Commit**

```bash
git add src/executor.ts src/executor.test.ts
git commit -m "Add executePromptHeadless for native headless claude -p prep runs"
```

---

### Task 7: `notifyApprovalTaskDue` in `notifier.ts`

**Files:**
- Modify: `src/notifier.ts`
- Create: `src/notifier.test.ts`

**Interfaces:**
- Produces: `notifyApprovalTaskDue(task: Task): Promise<void>` — consumed by Task 9 (`approvalTasks.ts`).
- Consumes: existing `sendMacNotification(title, message, subtitle?)` (already in `notifier.ts`).

**Files context:** `notifier.ts` currently has `sendMacNotification` (guarded by `if (process.platform !== 'darwin') return;`, calling `execFileAsync('osascript', [...])`) and `notifyTaskResult` (keyed to run status). This task adds a third notify function, keyed to "this approval task is due," not to a run result.

- [ ] **Step 1: Write the failing test**

Create `src/notifier.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/notifier.test.ts`
Expected: FAIL — `notifyApprovalTaskDue` is not exported yet.

- [ ] **Step 3: Implement `notifyApprovalTaskDue`**

In `src/notifier.ts`, add this export after the existing `notifyTaskResult` function:

```ts
export async function notifyApprovalTaskDue(task: Task): Promise<void> {
  const detail = task.prompt
    ? `Run "${task.prompt}" — needs your approval, can't run headlessly.`
    : "Needs your approval, can't run headlessly.";
  await sendMacNotification(`⏰ ${task.name} is due`, detail);
}
```

(`Task` should already be importable in this file — if not already imported, add `import { Task } from './types.js';` to the top imports.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/notifier.test.ts`
Expected: PASS (2 tests)

- [ ] **Step 5: Commit**

```bash
git add src/notifier.ts src/notifier.test.ts
git commit -m "Add notifyApprovalTaskDue notification"
```

---

### Task 8: `approvalTasks.ts` — claim and complete

**Files:**
- Create: `src/approvalTasks.ts`
- Create: `src/approvalTasks.test.ts`

**Interfaces:**
- Consumes: `getCronWindow` (Task 1), `getAllTasks`/`updateTask`/`getTask` (`config.ts`, existing), `getPrepOutputPath`/`getPrepOutputMetaPath` (Task 5), `logExecution` (`executor.ts`, existing).
- Produces: `PendingApprovalTask` interface, `getPendingApprovalTasks(): Promise<PendingApprovalTask[]>`, `completeApprovalTask(taskId: string, status: 'success' | 'failure', durationMs: number, error?: string): Promise<void>` — both consumed by Task 11 (CLI commands).

- [ ] **Step 1: Write the failing tests**

Create `src/approvalTasks.test.ts`:

```ts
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
// interprets cron fields in the machine's local timezone — see Task 1's note.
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/approvalTasks.test.ts`
Expected: FAIL — `src/approvalTasks.ts` doesn't exist yet.

- [ ] **Step 3: Implement `approvalTasks.ts`**

Create `src/approvalTasks.ts`:

```ts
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/approvalTasks.test.ts`
Expected: PASS (6 tests)

- [ ] **Step 5: Commit**

```bash
git add src/approvalTasks.ts src/approvalTasks.test.ts
git commit -m "Add getPendingApprovalTasks/completeApprovalTask (claim + complete)"
```

---

### Task 9: `approvalTasks.ts` — grace-window notify + headless prep

**Files:**
- Modify: `src/approvalTasks.ts`
- Modify: `src/approvalTasks.test.ts`

**Interfaces:**
- Consumes: `notifyApprovalTaskDue` (Task 7), `executePromptHeadless` (Task 6).
- Produces: `checkApprovalFallbacks(): Promise<void>`, `runHeadlessPrep(task: Task, windowKey: string): Promise<void>` — both consumed by Task 10 (wiring `cronito run`).

`runHeadlessPrep` is exported and independently awaitable specifically so it stays unit-testable — `checkApprovalFallbacks` calls it without awaiting (fire-and-forget), since prep can take minutes and must not block the per-minute scheduler tick.

- [ ] **Step 1: Write the failing tests**

Add to `src/approvalTasks.test.ts` (extend the existing mocks first — change the `vi.mock('./executor.js', ...)` block to expose a controllable `executePromptHeadless`, and add `Task` to the type import):

Replace the existing `vi.mock('./executor.js', ...)` block with:

```ts
// A separate vi.hoisted call (Task 8 already declared one above) — same
// hoisting requirement, additive rather than touching Task 8's block.
const { executePromptHeadlessMock, notifyApprovalTaskDueMock } = vi.hoisted(() => ({
  executePromptHeadlessMock: vi.fn(),
  notifyApprovalTaskDueMock: vi.fn(),
}));

vi.mock('./executor.js', () => ({
  logExecution: logExecutionMock,
  executePromptHeadless: executePromptHeadlessMock,
}));

vi.mock('./notifier.js', () => ({
  notifyApprovalTaskDue: notifyApprovalTaskDueMock,
}));
```

Then add:

```ts
import { checkApprovalFallbacks, runHeadlessPrep } from './approvalTasks.js';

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
    await runHeadlessPrep(task as any, WINDOW_KEY);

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
    await runHeadlessPrep(task as any, WINDOW_KEY);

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

  it('kicks off headless prep when prepPrompt is set', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 11, 3, 0));
    getAllTasksMock.mockResolvedValue([makeLiveTask({ prepPrompt: 'compute the verdict, do not post' })]);

    await checkApprovalFallbacks();
    // executePromptHeadless is called fire-and-forget; flush microtasks so the assertion is stable.
    await new Promise((resolve) => setImmediate(resolve));

    expect(executePromptHeadlessMock).toHaveBeenCalledWith(
      'compute the verdict, do not post',
      'sonnet',
      'Bash Read Grep Glob',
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/approvalTasks.test.ts`
Expected: FAIL — `checkApprovalFallbacks`/`runHeadlessPrep` are not exported yet.

- [ ] **Step 3: Implement `checkApprovalFallbacks` and `runHeadlessPrep`**

Add to `src/approvalTasks.ts`:
- Add `import { executePromptHeadless } from './executor.js';` and `import { notifyApprovalTaskDue } from './notifier.js';` and `import { Task } from './types.js';` to the top imports.
- Add this constant near the top (after the imports):

```ts
const GRACE_WINDOW_MS = 2 * 60 * 1000;
```

- Add these two exports at the end of the file:

```ts
export async function runHeadlessPrep(task: Task, windowKey: string): Promise<void> {
  const startTime = Date.now();
  const result = await executePromptHeadless(
    task.prepPrompt!,
    task.prepModel ?? 'sonnet',
    task.prepAllowedTools ?? 'Bash Read Grep Glob',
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

export async function checkApprovalFallbacks(): Promise<void> {
  const tasks = await getAllTasks();
  const now = new Date();

  for (const task of tasks) {
    if (!task.enabled || !task.requiresLiveSession) continue;

    const window = getCronWindow(task.cron, now);
    if (!window) continue;

    const msSinceExpected = now.getTime() - window.lastExpectedRun.getTime();
    if (msSinceExpected < GRACE_WINDOW_MS) continue; // still inside the grace window
    if (now.getTime() >= window.nextExpectedRun.getTime()) continue; // superseded by a newer occurrence

    const windowKey = window.lastExpectedRun.toISOString();
    if (task.lastHandledWindow === windowKey) continue;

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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/approvalTasks.test.ts`
Expected: PASS (all tests in the file)

- [ ] **Step 5: Commit**

```bash
git add src/approvalTasks.ts src/approvalTasks.test.ts
git commit -m "Add checkApprovalFallbacks (grace-window notify + headless prep)"
```

---

### Task 10: Wire `cronito run` to check approval fallbacks

**Files:**
- Modify: `src/cli.ts` (the `run` command's else-branch, currently `await runScheduler();`)

**Interfaces:**
- Consumes: `checkApprovalFallbacks` (Task 9), `runScheduler` (existing).

No new automated test — this is a one-line wiring change in the CLI entrypoint that's already covered indirectly by `checkApprovalFallbacks`'s own tests (Task 9). Verified manually in Task 14's end-to-end pass.

- [ ] **Step 1: Add the import**

In `src/cli.ts`, add to the existing imports (near the top, alongside the `runScheduler` import):

```ts
import { checkApprovalFallbacks } from './approvalTasks.js';
```

- [ ] **Step 2: Call it from the no-taskId branch of `run`**

Find this block in the `run` command's action handler:

```ts
      } else {
        // Run all pending tasks (default behavior)
        await runScheduler();
      }
```

Replace it with:

```ts
      } else {
        // Run all pending tasks (default behavior)
        await runScheduler();
        await checkApprovalFallbacks();
      }
```

- [ ] **Step 3: Verify the project builds**

Run: `npm run build`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/cli.ts
git commit -m "Wire cronito run to also check approval-task fallbacks"
```

---

### Task 11: New CLI commands — `pending-approval-prompts` and `complete`

**Files:**
- Modify: `src/cli.ts`

**Interfaces:**
- Consumes: `getPendingApprovalTasks`, `completeApprovalTask` (Task 8), `getTask` (existing, already imported in `cli.ts`).

These are the two commands `/cronito start-loop` (Task 13) polls and reports back through. No new automated test — this is CLI plumbing over already-tested functions; verified manually in Task 14.

- [ ] **Step 1: Add the import**

In `src/cli.ts`, extend the import from `./approvalTasks.js` (added in Task 10) to:

```ts
import { checkApprovalFallbacks, getPendingApprovalTasks, completeApprovalTask } from './approvalTasks.js';
```

- [ ] **Step 2: Add the `pending-approval-prompts` command**

Add this new command block in `src/cli.ts`, after the existing `run` command:

```ts
// ============= PENDING APPROVAL PROMPTS COMMAND =============
program
  .command('pending-approval-prompts')
  .description('List due tasks that require a live Claude Code session (polled by /cronito start-loop)')
  .action(async () => {
    try {
      const pending = await getPendingApprovalTasks();
      console.log(JSON.stringify(pending));
    } catch (error) {
      console.error(chalk.red('Error fetching pending approval prompts:'), error);
      process.exit(1);
    }
  });

// ============= COMPLETE COMMAND =============
program
  .command('complete <taskId>')
  .description('Record the result of a live-session task run (called by /cronito start-loop after executing a prompt)')
  .requiredOption('--status <status>', 'success or failure')
  .option('--duration <ms>', 'how long the run took, in milliseconds', '0')
  .option('--error <message>', 'error message when status is failure')
  .action(async (taskId: string, options: { status: string; duration: string; error?: string }) => {
    try {
      if (options.status !== 'success' && options.status !== 'failure') {
        console.error(chalk.red(`Invalid --status: ${options.status} (expected "success" or "failure")`));
        process.exit(1);
        return;
      }

      const task = await getTask(taskId);
      if (!task) {
        console.error(chalk.red(`Task not found: ${taskId}`));
        process.exit(1);
        return;
      }

      await completeApprovalTask(taskId, options.status, parseInt(options.duration, 10), options.error);
      console.log(chalk.green(`✓ Recorded ${options.status} for "${task.name}"`));
    } catch (error) {
      console.error(chalk.red('Error completing task:'), error);
      process.exit(1);
    }
  });
```

- [ ] **Step 3: Verify the project builds**

Run: `npm run build`
Expected: no errors.

- [ ] **Step 4: Manual smoke test**

```bash
node dist/cronito.cjs pending-approval-prompts
```
Expected: `[]` (no `requiresLiveSession` tasks exist yet — that's added in Task 14).

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts
git commit -m "Add pending-approval-prompts and complete CLI commands"
```

---

### Task 12: `cronito add`/`edit` support for live-session tasks

**Files:**
- Modify: `src/cli.ts` (the `add` and `edit` command action handlers)

**Interfaces:**
- Consumes: `Task.requiresLiveSession`/`prompt`/`prepPrompt` (Task 2).

No automated test — inquirer prompt flows aren't covered by any existing test in this codebase either; verified manually in Task 14 by actually running `cronito add`/`edit` through both branches.

- [ ] **Step 1: Update the `add` command's prompts**

In `src/cli.ts`, find the `add` command's `inquirer.prompt([...])` call (the array starting with the `name` question) and replace the whole array with:

```ts
      const answers = await inquirer.prompt([
        {
          type: 'input',
          name: 'name',
          message: 'Task name:',
          validate: (val) => (val ? true : 'Task name is required'),
        },
        {
          type: 'confirm',
          name: 'requiresLiveSession',
          message: 'Does this need a live Claude Code session to run (e.g. needs your approval mid-flow)?',
          default: false,
        },
        {
          type: 'input',
          name: 'command',
          message: 'Command to run:',
          when: (a) => !a.requiresLiveSession,
          validate: (val) => (val ? true : 'Command is required'),
        },
        {
          type: 'input',
          name: 'pwd',
          message: 'Working directory:',
          when: (a) => !a.requiresLiveSession,
          default: process.cwd(),
        },
        {
          type: 'input',
          name: 'prompt',
          message: 'Slash-command or prompt to run in the live session:',
          when: (a) => a.requiresLiveSession,
          validate: (val) => (val ? true : 'Prompt is required'),
        },
        {
          type: 'input',
          name: 'prepPrompt',
          message:
            'Anything safe to prep headlessly ahead of time? Must not take the gated action itself (leave blank to skip):',
          when: (a) => a.requiresLiveSession,
        },
        {
          type: 'list',
          name: 'cronPreset',
          message: 'When should it run?',
          choices: [
            { name: 'Every minute', value: '* * * * *' },
            { name: 'Every 5 minutes', value: '*/5 * * * *' },
            { name: 'Every 15 minutes', value: '*/15 * * * *' },
            { name: 'Every 30 minutes', value: '*/30 * * * *' },
            { name: 'Every hour', value: '0 * * * *' },
            { name: 'Daily at 9 AM', value: '0 9 * * *' },
            { name: 'Every Monday at 8 AM', value: '0 8 * * 1' },
            { name: 'Custom cron expression', value: 'custom' },
          ],
        },
        {
          type: 'input',
          name: 'cron',
          message: 'Enter cron expression (minute, hour, day, month, day-of-week):',
          when: (a) => a.cronPreset === 'custom',
          validate: (val) => {
            const result = validateCronExpression(val);
            return result.valid ? true : result.error || 'Invalid cron expression';
          },
        },
        {
          type: 'confirm',
          name: 'notifyOnFailure',
          message: 'Send a macOS notification if this task fails?',
          default: true,
        },
        {
          type: 'confirm',
          name: 'notifyOnSuccess',
          message: 'Send a macOS notification when this task succeeds?',
          default: false,
        },
      ]);

      const cron = answers.cronPreset === 'custom' ? answers.cron : answers.cronPreset;
      const task: Task = {
        id: uuidv4(),
        name: answers.name,
        command: answers.command ?? '',
        cron,
        pwd: answers.pwd ?? process.cwd(),
        enabled: true,
        notifyOnFailure: answers.notifyOnFailure,
        notifyOnSuccess: answers.notifyOnSuccess,
        createdAt: new Date().toISOString(),
        ...(answers.requiresLiveSession
          ? {
              requiresLiveSession: true,
              prompt: answers.prompt,
              prepPrompt: answers.prepPrompt || undefined,
            }
          : {}),
      };

      await addTask(task);
      console.log(chalk.green(`✓ Task "${task.name}" added with ID: ${chalk.cyan(task.id.slice(0, 8))}`));
```

(This replaces both the prompts array and the task-construction block right after it — keep the surrounding `try { ... } catch { ... }` as-is.)

- [ ] **Step 2: Update the `edit` command's prompts**

In `src/cli.ts`, find the `edit <taskId>` command's `inquirer.prompt([...])` call and replace the array with:

```ts
      const answers = await inquirer.prompt([
        {
          type: 'input',
          name: 'name',
          message: 'Task name:',
          default: task.name,
        },
        {
          type: 'confirm',
          name: 'requiresLiveSession',
          message: 'Does this need a live Claude Code session to run (e.g. needs your approval mid-flow)?',
          default: task.requiresLiveSession === true,
        },
        {
          type: 'input',
          name: 'command',
          message: 'Command to run:',
          default: task.command,
          when: (a) => !a.requiresLiveSession,
        },
        {
          type: 'input',
          name: 'pwd',
          message: 'Working directory:',
          default: task.pwd,
          when: (a) => !a.requiresLiveSession,
        },
        {
          type: 'input',
          name: 'prompt',
          message: 'Slash-command or prompt to run in the live session:',
          default: task.prompt,
          when: (a) => a.requiresLiveSession,
          validate: (val) => (val ? true : 'Prompt is required'),
        },
        {
          type: 'input',
          name: 'prepPrompt',
          message:
            'Anything safe to prep headlessly ahead of time? Must not take the gated action itself (leave blank to skip):',
          default: task.prepPrompt,
          when: (a) => a.requiresLiveSession,
        },
        {
          type: 'input',
          name: 'cron',
          message: 'Cron expression:',
          default: task.cron,
          validate: (val) => {
            const result = validateCronExpression(val);
            return result.valid ? true : result.error || 'Invalid cron expression';
          },
        },
        {
          type: 'confirm',
          name: 'notifyOnFailure',
          message: 'Send a macOS notification if this task fails?',
          default: task.notifyOnFailure !== false,
        },
        {
          type: 'confirm',
          name: 'notifyOnSuccess',
          message: 'Send a macOS notification when this task succeeds?',
          default: task.notifyOnSuccess === true,
        },
      ]);

      await updateTask(task.id, {
        name: answers.name,
        command: answers.command ?? '',
        pwd: answers.pwd ?? task.pwd,
        cron: answers.cron,
        notifyOnFailure: answers.notifyOnFailure,
        notifyOnSuccess: answers.notifyOnSuccess,
        requiresLiveSession: answers.requiresLiveSession || undefined,
        prompt: answers.requiresLiveSession ? answers.prompt : undefined,
        prepPrompt: answers.requiresLiveSession ? answers.prepPrompt || undefined : undefined,
      });
      console.log(chalk.green(`✓ Task "${answers.name}" updated`));
```

(This replaces both the prompts array and the `updateTask`/log block right after it — keep the surrounding `try { ... } catch { ... }` as-is.)

- [ ] **Step 3: Verify the project builds**

Run: `npm run build`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/cli.ts
git commit -m "Support requiresLiveSession/prompt/prepPrompt in cronito add/edit"
```

---

### Task 13: `/cronito start-loop` skill instructions (hardkoded-skills repo)

**Files:**
- Modify: `/Users/dario/Code/hardkoded/hardkoded-skills/plugins/hardkoded/skills/cronito/SKILL.md`
- Modify: `/Users/dario/Code/hardkoded/hardkoded-skills/plugins/hardkoded/skills/cronito/dist/cronito.cjs` (rebuilt artifact copy)

**Interfaces:**
- Consumes: `cronito pending-approval-prompts` and `cronito complete` (Task 11), driven via the harness's `ScheduleWakeup` tool.

- [ ] **Step 1: Build cronito and copy the artifact**

```bash
cd /Users/dario/Code/hardkoded/cronito
npm run build
cp dist/cronito.cjs /Users/dario/Code/hardkoded/hardkoded-skills/plugins/hardkoded/skills/cronito/dist/cronito.cjs
```

- [ ] **Step 2: Add the `## Commands` entries**

In `SKILL.md`, in the `## Commands` section, add these two entries after the existing `disable` entry (they're primarily for `/cronito start-loop` to call, but documenting them keeps the command list complete):

```markdown
**pending-approval-prompts** — List due tasks awaiting a live session
- Used internally by `/cronito start-loop` (see below) — not typically run by hand
- Prints JSON: `[{ id, name, prompt, dueSince, prepOutput? }]`

**complete `<taskId>` --status `<success|failure>` [--duration `<ms>`] [--error `<message>`]** — Record a live-session run's result
- Used internally by `/cronito start-loop` after it executes a claimed prompt
```

- [ ] **Step 3: Add the `## /cronito start-loop` section**

In `SKILL.md`, add this new section right after `## Commands` (before `## Schedule Formats (Cron)`):

```markdown
## /cronito start-loop

Some tasks need a live, already-authenticated Claude Code session instead of
running headlessly — e.g. anything that must ask you for approval before
taking an action. These are tasks created with `requiresLiveSession: true`
(via `cronito add`, when you answer yes to "Does this need a live Claude
Code session to run?").

`/cronito start-loop` turns this session into a poller for those tasks,
using `ScheduleWakeup` the same way the `/loop` skill does — no separate
process, survives context compaction.

On `/cronito start-loop`:

1. Run `bash <skill-dir>/cronito.sh pending-approval-prompts`.
2. If it returns tasks, for each one:
   - Execute its `prompt` exactly as if you'd typed it yourself — invoke the
     named skill/slash-command, do the real work, ask the user for
     approval/input wherever that skill would normally ask.
   - If the entry included `prepOutput`, use it instead of recomputing —
     tell the user "a headless prep pass already computed this, reviewing
     it now" and go straight to the parts that need a human.
   - Time how long the execution took, then run
     `bash <skill-dir>/cronito.sh complete <taskId> --status=success --duration=<ms elapsed>`
     (or `--status=failure --duration=<ms> --error="<message>"` if it failed).
3. If it returns no tasks, don't narrate an empty poll — just move on.
4. Call `ScheduleWakeup` with `delaySeconds: 270` and
   `prompt: "/cronito start-loop"` to re-enter this same skill next tick.
   270 seconds (not 300) keeps it inside the prompt-cache window.
5. Stop when the user says so, or via `ScheduleWakeup({ stop: true })`.

**Error handling:** if executing a claimed prompt fails, still call
`cronito complete --status=failure --error=<msg>` before continuing — a
failed run must not wedge the loop or vanish from `cronito logs` silently.
If `pending-approval-prompts` itself errors (cronito crash, corrupt
config), skip this tick and still schedule the next wakeup — a transient
cronito bug shouldn't kill the loop.
```

- [ ] **Step 4: Commit**

```bash
cd /Users/dario/Code/hardkoded/hardkoded-skills
git add plugins/hardkoded/skills/cronito/SKILL.md plugins/hardkoded/skills/cronito/dist/cronito.cjs
git commit -m "Add /cronito start-loop for approval-needed tasks"
```

---

### Task 14: Migrate `can-i-tag-weekly-reminder` and validate end-to-end

**Files:**
- Modify (local data, not source-controlled): `~/.cronito/config.json` (via `cronito edit`)
- Delete: `/Users/dario/.claude/scripts/can-i-tag-weekly-reminder.sh`
- Sync: `/Users/dario/.claude/skills/cronito/dist/cronito.cjs` and `cronito.sh` (mabl's vendored copy)

This is the manual proof pass — no unit test can cover "does a live Claude Code loop actually claim and run a prompt," since that requires a real interactive session.

- [ ] **Step 1: Sync the vendored copy in the mabl workspace**

```bash
cp /Users/dario/Code/hardkoded/hardkoded-skills/plugins/hardkoded/skills/cronito/dist/cronito.cjs /Users/dario/.claude/skills/cronito/dist/cronito.cjs
diff /Users/dario/Code/hardkoded/hardkoded-skills/plugins/hardkoded/skills/cronito/SKILL.md /Users/dario/.claude/skills/cronito/SKILL.md
```
If the `diff` shows the vendored `SKILL.md` is stale, copy it over too:
```bash
cp /Users/dario/Code/hardkoded/hardkoded-skills/plugins/hardkoded/skills/cronito/SKILL.md /Users/dario/.claude/skills/cronito/SKILL.md
```

- [ ] **Step 2: Edit the `can-i-tag-weekly-reminder` task**

```bash
bash /Users/dario/.claude/skills/cronito/cronito.sh edit can-i-tag-weekly-reminder
```
Answer:
- "Does this need a live Claude Code session to run?" → **yes**
- "Slash-command or prompt to run in the live session:" → `/can-i-tag-weekly`
- "Anything safe to prep headlessly ahead of time?" → a prompt worded to explicitly stop before the Slack post, e.g.:
  `Run /can-i-tag-weekly's verdict computation only — check tag-readiness across repos. Do NOT post to Slack and do NOT ask for approval; just output the full verdict text for a human to review later.`
- Leave the cron as `0 11 * * 1` (unchanged).

- [ ] **Step 3: Retire the standalone reminder script**

```bash
rm /Users/dario/.claude/scripts/can-i-tag-weekly-reminder.sh
```

- [ ] **Step 4: Verify the task shows up as pending once due**

Force the check without waiting for Monday by temporarily setting the cron to something imminent (e.g. `* * * * *`) via `cronito edit can-i-tag-weekly-reminder`, then after a minute:

```bash
bash /Users/dario/.claude/skills/cronito/cronito.sh pending-approval-prompts
```
Expected: JSON array containing the `can-i-tag-weekly-reminder` task with its `prompt`.

Restore the cron back to `0 11 * * 1` afterward.

- [ ] **Step 5: Run the live loop and confirm end-to-end behavior**

In a Claude Code session in the mabl workspace, run `/cronito start-loop` (with the cron still temporarily set to something imminent from Step 4, or by waiting for the next real Monday 11am). Confirm:
- The loop claims the task and actually runs `/can-i-tag-weekly` live, asking for your approval before any Slack post (rather than just notifying).
- `bash cronito.sh complete` gets called, and `bash cronito.sh dashboard` / `bash cronito.sh logs can-i-tag-weekly-reminder` show the new run.
- Stop the loop, then confirm that with no loop running, letting the task go overdue past the 2-minute grace window still fires the macOS notification, and (if you set a `prepPrompt`) that `~/.cronito/prep-output/can-i-tag-weekly-reminder.md` gets written and that a subsequent `pending-approval-prompts` call includes it.

- [ ] **Step 6: Restore the real schedule and commit the mabl-side script removal**

Set the cron back to `0 11 * * 1` if not already done, then:

```bash
cd /Users/dario/Code/mabl
git status
git add -A .claude/scripts/can-i-tag-weekly-reminder.sh
git commit -m "Retire can-i-tag-weekly-reminder.sh now that cronito runs it via start-loop"
```

(If `.claude/scripts/` isn't actually tracked in the mabl parent repo's git — check `git status` output first, per the workspace's own root `CLAUDE.md` — skip the commit and just confirm the file deletion took effect locally.)
