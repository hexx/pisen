# Treat Google Tasks as an external service, not as Pisen Tasks

Pisen can read and change the Owner's Google Tasks through Google's official
Tasks MCP server (`https://tasksmcp.googleapis.com/mcp/v1`), which follows
ADR-0003's rule that Google Workspace access goes only through Google's own MCP
servers. The server ID is `tasks`, so qualified tool names are `tasks__...`.

## Separate from the Task model

A **Google Task** is an item in one of the Owner's Google Tasks lists. It is not
a **Task** in `TasksDoc`: Google Tasks do not feed the Goal or the task KPI, and
Pisen neither mirrors Tasks into Google Tasks nor imports Google Tasks as
Tasks. `TasksDoc` remains the single source of truth for the Goal, so external
completion state cannot silently change `open_tasks`, `stale_tasks`, or
`ready_for_review_tasks` (ADR-0014, ADR-0015).

The integration is on-demand only. Pisen uses it when the Owner asks in
conversation; Digest, Sweep, Briefing, and Dreaming do not call Google Tasks.
This keeps every Motion's token cost and KPI semantics unchanged.

## Exposure and approval

Only existing-list task operations are offered to the model:

- Read-only, replay-safe: `tasks__list_task_lists`, `tasks__list_tasks`,
  `tasks__get_task`.
- Writes, replay-unsafe but ungated: `tasks__create_task`, `tasks__update_task`,
  `tasks__move_task`, `tasks__complete_task`, `tasks__uncomplete_task`.

Writes do not need an Approval because they touch the Owner's own external list
and every offered operation is reversible (`uncomplete_task` / `update_task`
can restore state). The Approval on `close_task` and terminal `update_task`
exists to stop the model driving Pisen's task KPI to zero by self-report; a
Google Task completion has no effect on that KPI.

`tasks__delete_task`, `tasks__undelete_task`, `tasks__create_task_list`, and
`tasks__update_task_list` are unclassified, so they are not registered at all
(ADR-0009). Task list creation and renaming are rare and destructive enough to
leave out; deletion matches the existing rule that the model never deletes a
Task.

Reads cover all of the Owner's lists. Writes go to the default list
(`taskListId: "~default"`) unless the Owner names another list in conversation.
No list ID is configured.

## Configuration and failure isolation

`config.mcp.tasks` defaults to the official endpoint, and
`assertGoogleMcpUrl()` allows only `tasksmcp.googleapis.com`. Minting a refresh
token now requests `https://www.googleapis.com/auth/tasks` (and
`tasks.readonly`), and `docs/google-oauth.md` adds `tasksmcp.googleapis.com` to
the enabled services.

A refresh token without the Tasks scope must not take down Gmail and Calendar.
The Worker registers and discovers the `tasks` server, but a connection failure
is logged and isolated; `settledSources()` treats `tasks` as optional and omits
it until a later wake reconnects. Gmail and Calendar remain required, and a
missing Tasks source fails closed because its tools are simply absent.

## Consequences

- Google Tasks can be used from conversation without widening the Goal or
  bypassing the `closesTask()` Approval boundary.
- The model has two task vocabularies (`create_task` for Pisen Tasks,
  `tasks__create_task` for Google Tasks); the persona names both explicitly.
- The Owner must enable `tasksmcp.googleapis.com`, add the Tasks scopes, and
  re-mint `GOOGLE_REFRESH_TOKEN`; until then the agent keeps working without
  Tasks tools.
- `delete_task` and list management require a future deliberate exposure-table
  edit, not a config change.
