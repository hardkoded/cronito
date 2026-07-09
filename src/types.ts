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

export interface Config {
  version: string;
  tasks: Task[];
}

export interface ExecutionLog {
  taskId: string;
  taskName: string;
  timestamp: string;
  status: 'success' | 'failure' | 'running';
  duration: number;
  stdout?: string;
  stderr?: string;
  error?: string;
}

export interface CronPreset {
  label: string;
  cron: string;
  description: string;
}
