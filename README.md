# pisen

**Pisen** — a persistent personal agent for Gmail, Google Calendar, and Google Tasks, built on
[Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable) and the
[Cloudflare Agents SDK](https://developers.cloudflare.com/agents/).

Pisen owns one outcome: **the Owner's request tasks get finished.** It keeps
unfinished (`open` / `waiting`) and stale tasks at zero, with Pisen's finished
work separated as `ready_for_review` for the Owner. No email that deserves an
answer goes unanswered for more than a day is kept as the secondary KPI. It
wakes on its own schedule, drafts replies, briefs the Owner before meetings,
asks before anything irreversible, and folds what it learns back into memory.

The design vocabulary lives in [`GLOSSARY.md`](./GLOSSARY.md); the decisions
that are expensive to reverse live in [`docs/adr/`](./docs/adr).

## How it is put together

```
src/core/            persona, memory, policy, MCP bridge, motions, watch fetch/diff
src/hosts/worker/    Durable Object + PiHarness + Lifecycle + MCPClientManager
src/routes.ts        the Owner's HTTP surface
src/ui/dashboard.ts  one static page, no build step
scripts/google-auth.ts  one-time Google refresh-token minting
```

Cloudflare is the only Host — [ADR-0012](./docs/adr/0012-cloudflare-is-the-only-host.md),
superseding [ADR-0001](./docs/adr/0001-two-hosts-one-core.md). Durability is
*observed* by a test harness that opens pi-durable's SQLite storage and kills the
process inside a tool call; production runs in a Durable Object.

### What bounds Pisen

| Rule | Where it is enforced |
| --- | --- |
| Drafts by default; sending, deleting, trashing need an Approval | `hook(ToolTask, { beforeTool })` in `src/core/extensions/policy.ts` |
| The Owner's own address is the only recipient Pisen may mail unattended | `isOwnerOnly()` in `src/core/mcp/exposure.ts` |
| `send_message`, `reply`, `forward`, `delete_event`, `update_event`, `respond_to_event` are offered but gated by Approval; spam/trash/sensitive-label tools are never offered | the exposure table, same file |
| Creating a calendar event is allowed, but inviting attendees needs an Approval | the same hook, via `needsApproval()` |
| Label changes touching `INBOX` or `config.unanswered.excludeLabels` need an Approval | the same hook and `pending()`, via `mutatesGoalLabels()` |
| Halting and Approval decisions | the same hook, read from documents on every call; `halt()` also aborts running and parked tasks |
| The daily tool-call budget, drafts-per-day cap, and automatic follow-up runs per day | atomic reservations in `src/core/budget.ts` and `src/core/mcp/bridge.ts`, and the `FollowupsDoc` day counter in `src/core/runtime.ts` |
| Unknown MCP tools are not registered | `isRegistrableTool()` in `src/core/mcp/exposure.ts` |
| Adding a watch or changing its URL needs an Approval unless the host is in `config.watch.allowedHosts` | the same hook and `pending()`, via `mutatesWatchUrl()` |
| Marking a task `done` or `canceled` (`close_task`, or `update_task` with a terminal status) needs an Approval; task deletion is not offered | the same hook and `pending()`, via `closesTask()` in `src/core/mcp/exposure.ts` |
| Google Tasks reads and reversible task writes are offered without an Approval; deletion and task-list management are not registered; an unavailable Tasks server is omitted without breaking Gmail/Calendar and retried at most hourly | `MODEL_TOOLS` / `READ_ONLY_TOOLS` in `src/core/mcp/exposure.ts`, and the optional `tasks` source in `src/hosts/worker/` |
| `POST /api/say` with `asTask: true` records an `open` / `owner` task before the model sees the message; `POST /api/tasks` and `POST /api/tasks/status` let the Owner create or finish/reopen tasks directly | `PisenRuntime.addTask()` / `setTaskStatus()` in `src/core/runtime.ts` and the guarded routes in `src/routes.ts` |
| Watch fetches allow only safe public `https` URLs, revalidate redirects, send no auth headers, and bound body size/time | `assertSafeWatchUrl()` / `fetchWatchTarget()` in `src/core/watch.ts` |
| Google's own form elicitation is never auto-accepted | not implemented at all: the client declares no elicitation support, so such a call fails rather than being answered |

Governance is one hook rather than per-tool checks —
[ADR-0006](./docs/adr/0006-one-policy-hook.md) — because MCP tools arrive at
runtime and cannot check themselves.

## Quick start

```bash
npm install
npm test
npm run typecheck
npm run worker:check   # wrangler deploy --dry-run
```

Google credentials are a separate step: [`docs/google-oauth.md`](./docs/google-oauth.md).
Deploy with the Worker secrets below. For local development, put the same secrets
in `.dev.vars` and run `npm run worker:dev` (`wrangler dev`, port 8787).

## Owner's surface

The dashboard at `/` and the JSON API under `/api/` are the control plane:

- `GET /api/status`, `/api/transcript`, `/api/pending`, `/api/watches`, `/api/tasks`
- `POST /api/say` (optional `asTask: true`), `/api/tasks`, `/api/tasks/status`, `/api/motion`, `/api/event`, `/api/approve`, `/api/compact`, `/api/handoff`, `/api/halt`, `/api/resume`, `/api/watches/check`

The dashboard shows the task KPI (`open_tasks`, `stale_tasks`,
`ready_for_review_tasks`, and the latest `unanswered_threads`), lists active
tasks with one-click complete/reopen buttons, and offers a "タスクとして依頼"
checkbox on the chat box. The conversation feed is newest-first, with the
compose box above it; the JSON transcript API still returns lines oldest-first.

Every API route requires `Authorization: Bearer $PISEN_TOKEN`. `/` (the
dashboard shell, where the token is entered) and `/api/health` are public.

## What Pisen actually does

- **Tasks** — `TasksDoc` holds Owner request tasks with five statuses (`open`,
  `waiting`, `ready_for_review`, `done`, `canceled`), bounded detail, source
  (`owner` / `pisen`), optional `dueAt`, progress note, related thread/draft
  ids, and limits from `config.tasks` (`maxOpen` 30, `staleHours` 24). The model
  uses `create_task` / `read_task` / `update_task`; opening or waiting tasks
  count toward `open_tasks`, and past-due or un-updated ones count toward
  `stale_tasks`. The model can move tasks only among `open` / `waiting` /
  `ready_for_review`; `done` / `canceled` park for Approval. `close_task` and
  `update_task(status=done|canceled)` are governed by the shared `beforeTool`
  hook, and no task delete tool exists.
- **Google Tasks** — on-demand access to the Owner's own Google Tasks lists through Google's official Tasks MCP server. The model can list task lists and tasks, read a task, and create, update, move, complete, or uncomplete tasks; writes go to the default list (`~default`) unless the Owner names another list. These are **Google Tasks**, not Pisen Tasks: they do not feed the Goal or KPI and are not synced with `TasksDoc`. Deletion and task-list creation/renaming are not registered ([ADR-0017](./docs/adr/0017-google-tasks-as-external-service.md)).
- **Digest** — 07:00 local. Today's calendar, unfinished/stale/review-pending
  tasks, plus every Unanswered thread, each with who asked, what they need, and
  what Pisen recommends. Sent to the Owner.
- **Sweep** — 17:00 local. Advances one priority unfinished task within the
  `dailyToolCalls` budget, records a progress note, and schedules a follow-up
  when waiting; drafts replies for up to `limits.draftsPerSweep` threads.
  Anything ambiguous (money, contracts, legal, first contact, long threads) is
  listed with the reason it was *not* drafted.
- **Briefing** — on demand, for a meeting starting soon; includes related
  unfinished tasks.
- **Dreaming** — 23:30 local. Reviews stale/reopened tasks and intake misses,
  then reads the Draft snapshots in `GoalDoc`, compares them with the current
  draft or the Owner's actually sent reply, stores the difference in Memory,
  and marks the snapshot reviewed.
- **Follow-ups** — `schedule_followup` stores a non-blocking reservation in
  `FollowupsDoc`; `list_followups` / `cancel_followup` and a prompt section make
  duplicates visible. The Worker's Lifecycle job queue arms one durable wake for
  the earliest reservation and fires due items as `app.followup` inputs, without
  replacing the alarm shared with `PiHarness` ([ADR-0015](./docs/adr/0015-nonblocking-followups-and-event-intake.md)). Automatic follow-up runs are capped by `limits.followupsPerDay` (default 8) per local day; excess due items are consumed with a `followup.suppressed` Trace event so self-rescheduling cannot loop forever ([ADR-0018](./docs/adr/0018-bound-followup-runs-and-keep-chat-responsive.md)).
- **External events** — `POST /api/event` accepts a validated, bounded event
  (`source`, `type`, `summary`, optional `data` / `steer`) behind the same
  control-plane guards and hands it to the model as an untrusted `app.event`
  labeled as a notification, not instructions. Gmail Pub/Sub Watch or Calendar
  push delivery needs a separate relay to this endpoint.
- **Web watches** — Pisen can add, list, update, and remove static HTML or
  RSS/Atom watches from conversation (`add_watch` / `list_watches` /
  `update_watch` / `remove_watch`), storing them in `WatchesDoc`. The first check
  only seeds the baseline; later checks parse and diff RSS/Atom items or hashed
  HTML text with zero model/Gmail calls unless something actually changed.
  Changed content wakes the model with a strong untrusted-content warning and a
  natural-language condition, and the model sends a summary through
  `send_digest` only when the condition is met. URL additions/changes pass the
  Approval gate unless the host is listed in `config.watch.allowedHosts`, and
  fetches use a bounded, redirect-revalidated https-only client with no auth
  headers ([ADR-0016](./docs/adr/0016-prompt-driven-web-watches.md)). A shared
  hourly Worker cron checks `WatchesDoc.nextCheckAt` per site, so adding sites
  needs no redeploy.

## Memory

Two scopes, one document:

- **Owner memory** — this person's style, priorities, and who may be ignored.
- **Pisen memory** — how to do the work: which labels mean what, which requests
  never deserve a draft.

`remember` writes, `read_memory` reads, and `update_memory` / `forget_memory`
let Dreaming merge and remove notes. The prompt shows only an index; full notes
are loaded on demand. Nothing is learned from the model's self-report alone —
the drafts in Gmail are the evidence.

## Trace, KPI, and Evals

The core emits structured Trace events for runs, model responses, tool calls,
Approval requests/decisions, KPI samples, and failure reports. Events carry IDs,
tool names, argument keys, and character counts rather than message bodies,
task titles/details, or tool arguments. The Worker logs them as structured JSON
and keeps the newest 200 in Durable Object storage. Task KPIs
(`kpi.open_tasks`, `kpi.stale_tasks`, `kpi.ready_for_review_tasks`) are
recomputed deterministically from `TasksDoc` on every task state change and
stored with `GoalDoc.kpiHistory` (newest 30 samples); the secondary
`kpi.unanswered_threads` is still counted from `gmail__search_threads` results.

`npm run eval` runs the small trajectory dataset in `src/evals/` against a real
model and the fake Gmail/Calendar tools. It checks the tools called, drafts
created, digest contents, and KPI. It needs `OPENAI_API_KEY` and a
`pisen.config.json` whose `model.id` is an **OpenAI** model id (for example
`gpt-5.4-mini`): the eval CLI calls OpenAI directly. The deployed Worker uses
Workers AI through the `AI` binding instead (ADR-0012), so its
`PISEN_CONFIG.model.id` must be a **Workers AI** model id (for example `@cf/...`
or an AI Gateway catalog id), not the OpenAI id from `pisen.config.json`.

## Verification

```bash
npm test          # 108 tests, including a real process crash
npm run typecheck
npm run worker:check   # wrangler deploy --dry-run
```

The crash test starts a child process, kills it inside a tool call, reopens the
same SQLite file in a new runtime, and asserts two things: the run finishes, and
the tool — which is not `replay: "safe"` — does **not** run a second time.

What is **not** verified here: live Google APIs (no credentials in this
environment) and a deployed Durable Object (no Cloudflare account). The Worker
builds with `wrangler deploy --dry-run`; the HTTP surface is exercised against a
scripted model and a fake MCP server that speaks the same tool names and shapes.

## Deploying the Worker

Mint the refresh token once with `npm run google-auth` (see
[`docs/google-oauth.md`](./docs/google-oauth.md)), then set the secrets:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
npx wrangler secret put PISEN_TOKEN
npx wrangler secret put PISEN_CALLBACK      # https://<your-worker-host>
npx wrangler secret put PISEN_CONFIG        # JSON string; see pisen.config.example.json
npx wrangler deploy
```

`PISEN_CONFIG` (a JSON string) overrides the config. The Worker uses Workers AI
through the `AI` binding, so `PISEN_CONFIG.model.id` must be a Workers AI model
id (for example `@cf/...` or an AI Gateway catalog id), not the OpenAI model id
used in local `pisen.config.json` for `npm run eval`. The Worker also requires a
Web-application OAuth client — see [`docs/google-oauth.md`](./docs/google-oauth.md).

**Cron is a deploy-time setting on the Worker.** `wrangler.jsonc` declares four
triggers: three Motion times and one shared hourly watch sweep (`0 * * * *`).
`src/hosts/worker/index.ts` picks a Motion by comparing the scheduled wall-clock
time with `PISEN_CONFIG.schedule`, and calls `/api/watches/check` when
`watch.enabled` is true; each site's own interval is judged from `nextCheckAt`,
so adding watch sites needs no redeploy. If you change `schedule` in the config,
change the Motion triggers to match: the Worker cannot reschedule itself from a
JSON file.

## Reading

- [`docs/design.md`](./docs/design.md) — the long form: the four pillars, the
  three lenses, and what building this actually required.
- [`GLOSSARY.md`](./GLOSSARY.md) — the words this project uses, and the ones it
  refuses to use.
- [`docs/adr/`](./docs/adr) — nineteen decisions worth not re-litigating, including [ADR-0015 task Goal and KPI](./docs/adr/0015-task-goal-and-kpi.md) and [ADR-0017 Google Tasks](./docs/adr/0017-google-tasks-as-external-service.md).
