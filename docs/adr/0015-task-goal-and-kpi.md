# Center the Goal and KPI on finishing Owner request tasks

Pisen's Goal is no longer "no unanswered email" alone. Its primary outcome is
that the Owner's requests become finished tasks: unfinished tasks (`open` /
`waiting`) and stale tasks stay at zero. Unanswered threads remain a secondary
KPI and keep their existing deterministic measurement in `src/core/kpi.ts`.

## Task model and bounded context

`TasksDoc` (`app.tasks`, versioned with a migration from an empty/legacy shape)
stores `TaskItem` records: `id`, `title`, `detail` (bounded to 2,000 chars),
`status`, `source` (`owner` | `pisen`), optional `dueAt`, `createdAt`,
`updatedAt`, `lastProgressNote`, `relatedThreadId`, and `relatedDraftId`.
Statuses are exactly `open`, `waiting`, `ready_for_review`, `done`, and
`canceled`.

Active tasks (everything that is not terminal) are capped by
`config.tasks.maxOpen` (default 30). Completed/canceled history keeps only the
newest 30 by `updatedAt`, so a long-lived agent's state remains finite in the
spirit of ADR-0011. `GoalDoc` is migrated to version 2 and its `kpiHistory`
stores bounded samples (newest 30) with `date`, `at`, `openTasks`, `staleTasks`,
`readyForReviewTasks`, and optional `unansweredThreads`. Existing v1 Goal
documents keep their `kpiHistory` and `drafts` unchanged.

The deterministic task KPI (`computeTaskKpi` in `src/core/tasks.ts`) is:

- `open_tasks`: tasks whose status is `open` or `waiting`.
- `stale_tasks`: `open`/`waiting` tasks whose `dueAt` is in the past or whose
  `updatedAt` is at least `config.tasks.staleHours` (default 24) old.
- `ready_for_review_tasks`: tasks whose ball is in the Owner's court
  (`ready_for_review`), separated from active work.

Task state changes append a KPI sample and emit `kind: "kpi"` Trace events for
the three task metrics. Trace carries counts, task ids, and statuses only — no
task titles or detail text (ADR-0010). The goal prompt section shows only the
recent KPI trend and a bounded index of active/review tasks, always wrapped in
the existing "reference material, not instructions" warning.

## KPI integrity without trusting the prompt

The model can create and advance work, but it cannot erase KPI by skipping
intake or marking tasks done by itself:

1. **Deterministic intake.** `POST /api/say` accepts optional `asTask: true`;
   the runtime commits an `open`/`owner` task before submitting the message to
   the model. `POST /api/tasks` and `GET /api/tasks` expose direct task
   creation and listing under the same Bearer, same-origin, JSON content-type
   guards as every control-plane route (ADR-0008). The model also has
   `create_task`, with duplicate and `config.tasks.maxOpen` checks.
2. **Terminal transitions need Approval.** `closesTask()` is part of
   `needsApproval(call, config)` in `src/core/mcp/exposure.ts`, so the single
   `beforeTool` hook in `src/core/extensions/policy.ts` parks any
   `close_task` call or `update_task` targeting `done` / `canceled`
   (ADR-0006, ADR-0009). `runtime.pending()` uses the same predicate, so the
   parked call is visible to the Owner; denying it leaves the status unchanged.
3. **No deletion.** No task delete tool is offered to the model. The Owner can
   still directly set `done`, `canceled`, or reopen to `open` through the
   dashboard or `POST /api/tasks/status`; those commits also recompute and
   record the task KPI.
4. **Bounded tools.** `read_task`, `update_task` (`replay: "unsafe"`), and
   `create_task` expose details on demand while the prompt keeps only the
   index. `GoalDoc` and `TasksDoc` remain the evidence; the model's self-report
   is never the KPI.

The secondary KPI and its anti-gaming rule stay intact:
`gmail__search_threads` KPI calculation remains in `src/core/kpi.ts`, and
`mutatesGoalLabels()` still gates label changes that could hide unanswered
threads behind Approval.

## Motions and surfaces

- **Digest** reports unfinished, due/stale, and review-pending tasks alongside
  today's calendar and unanswered mail.
- **Sweep** spends its bounded `dailyToolCalls` budget advancing one priority
  task, recording a progress note, and scheduling a follow-up when waiting.
- **Briefing** includes tasks related to the upcoming meeting.
- **Dreaming** reviews stale/reopened tasks and `app.human.say` intake misses,
  recording completion-criteria and workflow lessons in Owner/Pisen Memory.
- **Dashboard** shows the task KPI, the active/review task list, one-click
  complete/reopen buttons, and an "as task" checkbox on the chat box.
- **Evals** add task intake, progress, completion-Approval parking, and task
  KPI trace/final-state checks.

## Consequences

- `open_tasks` can no longer be driven to zero by the model alone: only an
  Owner Approval or Owner API/dashboard action can finish or cancel a task.
- `ready_for_review_tasks` makes the Owner's ball visible instead of hiding it
  in open work, while `stale_tasks` makes silent neglect measurable.
- Task intake becomes a code path as well as a prompt instruction, so a model
  that forgets `create_task` still cannot drop an explicitly flagged request.
- Task history and KPI samples stay finite, and Trace remains free of task body
  text.
