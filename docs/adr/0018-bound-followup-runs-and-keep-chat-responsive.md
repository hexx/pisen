# Bound automatic follow-up runs and keep Owner chat responsive

Non-blocking follow-ups (ADR-0015) let the model schedule itself, and the task
Goal prompts (ADR-0015 task goal) tell it to recheck unfinished work "in a few
hours". Because the duplicate guard only rejects a similar note within 15
minutes, a model could schedule another follow-up every time one fired, turning
a reminder into an unbounded loop of Workers AI and Google MCP calls. The
follow-up prompt now says not to rebook the same check, and
`limits.followupsPerDay` (default 8) hard-caps how many automatic follow-up runs
are submitted per local day. The counter lives in `FollowupsDoc` (version 2:
`day`, `fired`). Due items over the cap are consumed and reported as a
`followup.suppressed` Trace event instead of staying due and hot-looping the
wake job.

Two related fixes keep Owner chat from looking ignored during or after this
kind of activity:

- `steeringMode: "all"` places every queued Owner steer at the next boundary,
  rather than one message per turn when several chats arrive during a run.
- `afterFailedRun: "continue"` resumes queued inputs after a failed run instead
  of leaving them in the inbox until some future input arrives.
- `/api/status` now reports `queued` and the latest `failure` (`reason` and
  bounded `detail`), and the dashboard shows waiting/failed state, so a failed
  model call is visible rather than indistinguishable from an ignored message.

## Optional Google MCP retry throttle

The Worker registers Google Tasks as an optional MCP server (ADR-0017). MCP
client failures are recorded and not retried automatically, but
`connectAndDiscover()` bypasses that recorded failure. The Worker now attempts
an unavailable optional server at most once per hour (persisted in DO storage as
`pisen:mcp-attempt:<id>:<token-fingerprint>`) and registers it with
`maxAttempts: 1`, so a missing Tasks scope does not spend Google API calls on
every wake. Required Gmail and Calendar servers stay strict.

Both the retry key and the access-token cache (`google.access`) include a
SHA-256 fingerprint of the current `GOOGLE_REFRESH_TOKEN`. Updating the secret
therefore invalidates the stale access token and the retry throttle immediately,
instead of waiting up to an hour. Optional connection failures now log the MCP
settlement phase and error (or that authorization is required), rather than only
reporting a source with zero tools.

The dashboard's refresh loop also skips polls while the tab is hidden and
polls every 10 seconds instead of every 4 seconds (it still refreshes
immediately after an Owner action), so an open dashboard no longer generates
five API requests every 4 seconds around the clock.

## Consequences

- Automatic follow-up model calls are bounded per day; the cap is configurable
  via `limits.followupsPerDay`.
- Human chats are delivered together at the next boundary and are not stranded
  behind a run that failed before its next boundary.
- A missing Tasks scope costs at most one failed connection attempt per hour
  instead of one per wake.
