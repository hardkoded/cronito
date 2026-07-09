# Live-session loop for approval-needed tasks

**Date:** 2026-07-09
**Repos touched:** `cronito` (data model, scheduler, CLI), `hardkoded-skills` (the `/cronito start-loop` skill behavior, in the vendored `cronito` skill under `plugins/hardkoded/skills/cronito/SKILL.md`)

## Problem

cronito currently has exactly one execution path: a system cron entry ticks every minute, calls `cronito run`, and `runScheduler()` shells out to whatever due task's `command` is (`child_process.exec`). This works for anything that's a plain shell command or a self-contained headless `claude -p "<prompt>"` invocation (see mabl's wrapper scripts under `~/.claude/scripts/*.sh`, which export a long-lived OAuth token because cron's non-interactive context can't reach the keychain-backed login session).

It structurally cannot support a task that needs a human to answer something mid-flow. `can-i-tag-weekly` is the concrete example: it posts a tag-readiness verdict to `#ops` but needs live approval before that post, so today it doesn't run headlessly at all — the "task" is just a macOS notification reminding the user to go run `/can-i-tag-weekly` themselves.

## Goal (v1 scope)

Let a task mark itself as needing a live, already-authenticated Claude Code session. When a user has started a `/cronito start-loop` session, due tasks of this kind get claimed and actually executed inside that live conversation — so the assistant can ask the user for approval right there, instead of just reminding them to do it manually later.

When no loop is around, the task still shouldn't necessarily sit completely idle: v1 also includes an optional **headless prep** run — a safe, non-gated, read-only portion of the work (e.g. computing the tag-readiness verdict) that runs headlessly via `claude -p` and leaves its output ready for whoever eventually handles the approval-gated tail, so that step doesn't start from zero.

**Explicitly out of scope for v1:** migrating the existing headless `claude -p`-driven tasks (`daily-downstream-prs`, `prod-error-triage`, `pr-chains-check`, `prod-log-watch`) onto this mechanism. They work today; this ships proven on `can-i-tag-weekly` first.

## Rejected alternatives

- **Broad migration of all prompt-driven tasks now.** More blast radius on tasks that already work, no immediate upside — revisit after v1 proves out.
- **Queue-and-catch-up when no loop is connected.** Adds persistent "pending" state for a task whose whole point is asking a human; the existing notification already reaches the human. Keep it simple: no loop running at the due time → same notification as today, nothing queued.
- **cronito driving Claude Code directly (e.g. spawning/controlling a session).** Couples a generic, agent-agnostic OSS CLI to one specific agent harness. Keep cronito a passive, polled data layer; put all Claude-Code-specific behavior in the skill layer.
- **Reinterpreting the existing `command` field as a prompt for these tasks.** Saves a field but overloads `command`'s meaning based on a flag, which is more confusing to read in `config.json` than an explicit separate field.
- **Letting the headless prep run use the same `prompt` as the live loop, hoping the approval step just goes unanswered safely under `-p`.** Undefined behavior — non-interactive `claude -p` has no one to answer an approval question, so relying on that path being safely skipped is fragile. Headless prep must use an explicitly different, explicitly non-gated prompt (see `prepPrompt` below), not the live `prompt` run unattended.

## Data model (cronito repo — `src/types.ts`)

```ts
export interface Task {
  // ...existing fields unchanged...
  requiresLiveSession?: boolean; // default false/unset: today's behavior, untouched
  prompt?: string;               // slash-command or NL instruction; only used when requiresLiveSession is true
  lastClaimedAt?: string;        // internal bookkeeping, not shown in `list`; prevents double-claim within one due window

  // Optional headless prep, only meaningful when requiresLiveSession is true:
  prepPrompt?: string;           // explicitly non-gated variant of `prompt` — must not take the gated action itself
  prepModel?: string;            // default 'sonnet'
  prepAllowedTools?: string;     // default a minimal read-only set, e.g. "Bash Read Grep Glob"
  lastHandledWindow?: string;    // ISO timestamp of the occurrence the grace-window fallback (notify + prep) last handled — separate from lastClaimedAt so notifying doesn't block a later live-loop claim, and claiming doesn't block re-notifying a still-different window
}
```

Also: `cronito health`/`dashboard`'s existing stall check flags any task overdue by more than 5 minutes. That's wrong for `requiresLiveSession` tasks, which are *expected* to sit unclaimed while waiting on a human — so their stall threshold is widened to 24 hours instead of 5 minutes.

- `requiresLiveSession` unset/false: `command`, `pwd`, cron-driven headless execution — completely unchanged.
- `requiresLiveSession: true`: `runScheduler()` (the cron path) never executes it via `child_process.exec`. `command`/`pwd` are not required for these tasks. Its fates are: the notification fallback, an optional headless prep run (if `prepPrompt` is set), or being claimed by a live loop (see below) — not mutually exclusive; prep and notification both happen on the same unclaimed-after-grace-window path.

`cronito add` / `cronito edit` gain one new prompt: "Does this need a live Claude Code session to run (e.g. needs your approval mid-flow)?" — if yes, the flow asks for `prompt`, then optionally for `prepPrompt` ("anything safe to prep headlessly ahead of time? leave blank to skip").

## Scheduler & CLI changes (cronito repo)

**`cronito pending-approval-prompts`** (new command)
- Returns due `requiresLiveSession` tasks as JSON: `{ id, name, prompt, dueSince, prepOutput? }`. `prepOutput` is included (inline, or a path if large) when a prep run has already completed for this due window — see below — so the live loop can use it instead of recomputing.
- Internally reuses the existing `getTasksThatShouldRun()` cron-matching logic (the one place scheduling truth already lives), filtered to `requiresLiveSession === true`.
- Claim semantics: the moment a task is returned as due, its `lastClaimedAt` is stamped for that due window (same "do we already have a record for this window" pattern `checkIfStalled` already uses for stall detection, not a new mechanism). A second call within the same due window returns an empty list for that task — no double-claim if two loops/terminals poll around the same time.
- This is what `/cronito start-loop` polls every ~5 minutes.

**`cronito complete <taskId> --status=success|failure [--error=<msg>]`** (new command)
- Called by the loop after it actually runs the prompt live.
- Appends a normal `ExecutionLog` entry to `history.jsonl` (duration = now − claim time), so `dashboard` / `health` / `logs` keep working identically across shell and live-session tasks with no changes needed to those commands or their rendering.

**Notifier fallback (generalizes today's bespoke `can-i-tag-weekly-reminder.sh`)**
- `runScheduler()`'s tick, on seeing a due `requiresLiveSession` task still unclaimed after a fixed 2-minute grace window (giving an already-running loop a chance to claim it first), fires a macOS notification via the existing `notifier.ts`, built from `task.name` / `task.prompt`. This fires immediately at grace-window expiry regardless of prep — it's just "this is due," not "this is ready."
- The standalone `can-i-tag-weekly-reminder.sh` script and its cronito task entry get replaced by setting `requiresLiveSession: true` + `prompt: "/can-i-tag-weekly"` on that task; the bespoke script is retired.
- No configurable per-task grace window in v1 — fixed 2 minutes for all `requiresLiveSession` tasks.

**Headless prep fallback (new)**
- Same grace-window trigger as the notification (2 minutes unclaimed), but only if the task has a `prepPrompt`. Runs independently of, and in parallel with, firing the notification — the notification isn't held up waiting for prep to finish, since prep can take minutes (comparable to today's existing headless tasks, which run 300–700s).
- cronito gains a native headless-`claude -p` executor (`executePromptHeadless(prompt, model, allowedTools)` in `executor.ts`) — this formalizes, inside cronito itself, the same pattern mabl's bash wrappers do today (export the long-lived OAuth token, spawn `claude -p`, capture output, enforce a timeout), rather than requiring a bespoke shell script per task.
- Output is written to `~/.cronito/prep-output/<taskId>.md` (overwritten per run — only the latest matters) and logged as its own `ExecutionLog` entry (so prep runs show up in `dashboard`/`logs` like any other execution).
- **Important:** `prepPrompt` must be worded to explicitly avoid the gated action (e.g. for can-i-tag-weekly: "compute the tag-readiness verdict across repos; do not post to Slack or ask for approval — just output the findings for a human to review later"). This is a prompt-authoring responsibility when the task is created, not something cronito can enforce structurally.
- When the live loop later claims the same task (whether minutes or days later — prep output isn't queued/retried, it just sits there as the latest snapshot), `pending-approval-prompts` hands it the prep output so the live run can skip straight to reviewing/approving instead of recomputing.

## `/cronito start-loop` behavior (hardkoded-skills repo — `plugins/hardkoded/skills/cronito/SKILL.md`)

Pure skill instructions — no new binary/daemon. Driven by the harness's own `ScheduleWakeup` primitive (the same mechanism `/loop` uses), so it survives context compaction without a separate long-running process.

On `/cronito start-loop`:
1. Run `bash cronito.sh pending-approval-prompts`.
2. If it returns tasks: for each one, execute `prompt` exactly as if the user had typed it — invoke the named skill/slash-command, do the real work, ask the user for approval/input wherever that skill would normally ask. If the response included `prepOutput`, pass it along (e.g. "here's a prior headless prep result — use it rather than recomputing, and go straight to the approval step") instead of redoing the analysis. When done (or on failure), run `bash cronito.sh complete <taskId> --status=success|failure [--error=...]`.
3. If empty: no disruptive narration — an empty poll every 5 minutes doesn't need a status line.
4. Call `ScheduleWakeup({ delaySeconds: 270, prompt: "/cronito start-loop", reason: "polling cronito for due approval-needed tasks" })` to re-enter this same skill next tick. 270s (not 300s) keeps it inside the prompt-cache TTL.
5. Stops when the user says so, or via `ScheduleWakeup({ stop: true })`.

**Error handling**
- If executing the claimed prompt throws/fails, still call `cronito complete --status=failure --error=<msg>` before continuing — a failed task must not wedge the loop or vanish from the logs silently.
- If `pending-approval-prompts` itself errors (CLI crash, corrupt `config.json`), log it, skip this tick, still schedule the next wakeup — a transient cronito bug shouldn't kill the loop.

## Testing

- **cronito has no test suite or test runner configured today** (`package.json` has only `build`/`dev` scripts). This work needs to add one (e.g. vitest) to cover:
  - `pending-approval-prompts`: due-task matching, no double-claim within one due window, and correct `prepOutput` inclusion when present.
  - `complete`: correct `ExecutionLog` shape/append, consistent with what `dashboard`/`logs` already parse.
  - The 2-minute grace-window notifier fallback, and the headless prep fallback (including that it runs independently of the notification, and that its output is logged and picked up by a later claim).
- **Manual end-to-end pass:** mark `can-i-tag-weekly-reminder` as `requiresLiveSession: true` with `prompt: "/can-i-tag-weekly"` and a `prepPrompt` worded to stop before the Slack post, run `/cronito start-loop`, confirm it's claimed and runs live with a working approval step, confirm `cronito complete` logs correctly and `dashboard`/`health` reflect it, confirm the notification still fires when no loop is running, and confirm prep output shows up and is actually used when the loop claims a task after prep already ran.

## Open items for the implementation plan

- Whether to add vitest (or another runner) as a new devDependency, and how much backfill test coverage for *existing* (untested) scheduler/executor code is worth doing opportunistically while touching those files.
- Exact CLI JSON output shape for `pending-approval-prompts` (field names above are indicative, not final).
- Prep-output retention/cleanup policy (currently: overwrite-per-run, no history kept — confirm that's sufficient, or if old prep outputs should be retained alongside `history.jsonl` for audit purposes).
- Timeout for the headless prep executor — existing bash-wrapper headless tasks run 300–700s; `executePromptHeadless` needs a sane default (e.g. mirror `executor.ts`'s existing 1-hour `executeCommand` timeout, or something tighter specific to prep).
- The actual `prepPrompt` wording for `can-i-tag-weekly` is a real prompt-engineering task, not just config — needs care to reliably stop before the Slack-post step every time.
