# pisen

A personal agent that owns one outcome for one person: the Owner's request tasks get finished. It works across Gmail and Google Calendar, wakes on its own schedule, and keeps improving from what it learns about its owner.

## Language

**Pisen**:
The agent itself — one continuous identity with one owner, not a chat session.
_Avoid_: assistant, bot, copilot

**Owner**:
The single person whose mail and calendar Pisen acts on and for. Pisen has exactly one Owner.
_Avoid_: user, account, customer

**Goal**:
The outcome Pisen is responsible for, stated as a result rather than an action, and measured by a KPI. For Pisen, the primary Goal is completing the Owner's request tasks: keep unfinished (`open` / `waiting`) and stale tasks at zero, with reviewed work separated as `ready_for_review`.
_Avoid_: objective, mission

**Task**:
One concrete request the Owner wants finished, tracked in `TasksDoc`. It has a title, bounded detail, source (`owner` or `pisen`), optional due time, progress note, and one of five statuses: `open`, `waiting`, `ready_for_review`, `done`, or `canceled`. The model may move a Task among the first three; `done` and `canceled` need the Owner's Approval. Tasks are never deleted by the model.
_Avoid_: todo, ticket, job

**Google Task**:
One item in the Owner's own Google Tasks lists, reached through Google's official Tasks MCP server as an external service like Gmail or Calendar. It is not a Task: Google Tasks do not feed the Goal or KPI, and Pisen neither mirrors Tasks into Google Tasks nor imports Google Tasks as Tasks.
_Avoid_: task, todo

**Unanswered thread**:
A Gmail thread the Owner is expected to answer — bulk mail, automated senders, and threads the Owner has dismissed are not counted — whose newest message is inbound and has gone without a reply for over 24 hours. It is the secondary KPI, not the whole Goal.
_Avoid_: pending email, backlog, open thread

**Motion**:
A recurring kind of work Pisen performs toward the Goal, such as the morning digest, the follow-up sweep, or meeting prep.
_Avoid_: job, cron, routine, workflow

**Digest**:
The morning message that tells the Owner what today holds, which tasks are unfinished or stale, and which threads need them.
_Avoid_: summary, report, briefing

**Briefing**:
The context Pisen assembles before a meeting: who is attending, what was last said, what is undecided, and which unfinished tasks relate to it.
_Avoid_: prep, notes, recap

**Draft**:
A reply Pisen composes and leaves in the Owner's drafts folder. A Draft is Pisen's default output for anything that leaves the account.
_Avoid_: reply, response, outgoing mail

**Approval**:
A decision only the Owner can make, required before Pisen takes an action that cannot be undone, including marking a Task `done` or `canceled`.
_Avoid_: confirmation, consent, sign-off

**Halt**:
The Owner's order that Pisen stop acting — current work and parked tasks stop too — and stay stopped until the Owner lifts it.
_Avoid_: pause, stop, kill switch

**Memory**:
What Pisen carries from one run to the next. It has two scopes: Owner memory (this person's preferences) and Pisen memory (what Pisen has learned about doing the work).
_Avoid_: context, history, state

**Dreaming**:
A scheduled run in which Pisen reads its own recent traces, including stale or reopened tasks, and folds what it learned into Memory.
_Avoid_: consolidation, compaction, reflection

**Steer**:
A message from the Owner that joins work already in flight and changes its course, rather than waiting behind it.
_Avoid_: interrupt, message, follow-up

**Trace**:
The record of one run: what Pisen was asked, what it did, and how it ended. Dreaming and evals read Traces.
_Avoid_: log, telemetry, audit trail

**KPI**:
The number that says whether the Goal is being met. For Pisen the primary task KPIs are `open_tasks` (`open` / `waiting`), `stale_tasks` (past due or no progress for `config.tasks.staleHours`), and `ready_for_review_tasks`; `unanswered_threads` remains the secondary mail KPI. All are measured deterministically from evidence, not from the model's self-report.
_Avoid_: metric, score

**Compaction**:
Shrinking what the model sees by summarizing older transcript entries while keeping them in storage.
_Avoid_: summarization, reset, Dreaming

**Eval**:
A repeatable check of one Trace's trajectory and result against a case, run against a real model or a scripted one.
_Avoid_: test, benchmark
