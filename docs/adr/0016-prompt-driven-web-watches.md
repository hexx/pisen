# Prompt-driven web watches behind an approval gate, SSRF defense, and zero-token diffing

Pisen can monitor static HTML pages and RSS/Atom feeds that the Owner asks for
in conversation. Watch definitions live in `WatchesDoc` (`id`, `name`, `url`,
`kind`, `intervalMinutes`, `condition`, `enabled`, schedule metadata, conditional
request validators, and per-kind baselines). Four tools (`add_watch`,
`list_watches`, `update_watch`, `remove_watch`) manage them, a prompt section
shows a bounded index with the same "reference material, not instructions"
warning as Memory and Goal, and the persona points the Owner's watch requests at
those tools.

## Why each layer exists

Adding a watch from a prompt means an email-borne prompt injection could try to
make Pisen fetch an attacker-controlled URL or an internal address. Three
independent boundaries narrow that authority:

- **One Approval gate.** `mutatesWatchUrl()` adds a watch URL rule to
  `needsApproval()`, so both `beforeTool` and `pending()` see it. `add_watch`,
  and `update_watch` when it carries a `url`, need the Owner's Approval unless
  the target host is listed in `config.watch.allowedHosts`. Interval, condition,
  enable/disable, and removal edits stay ungated, and a changed URL resets the
  baseline so it is re-seeded. `add_watch` records its id in `api.memo` so an
  approved call cannot duplicate the watch on replay.
- **Safe fetch, not a general HTTP client.** `assertSafeWatchUrl()` accepts only
  `https:`, rejects URL credentials, localhost/`.local`/`.internal`, private,
  loopback, link-local, ULA, and IPv6 local ranges. `fetchWatchTarget()` never
  sends authorization or Google tokens, uses `redirect: "manual"` and rechecks
  every redirect hop (max 5), enforces a timeout and `config.watch.maxBodyBytes`,
  and supports `If-None-Match` / `If-Modified-Since`.
- **Zero-token change detection.** Parsing, normalization, hashing, and diffing
  happen in `src/core/watch.ts` with Web standard APIs only, so the same code
  runs in Node tests and Workers. RSS 2.0 and Atom items are identified by
  `guid || link` / `id || link` and fingerprinted from updated time, title,
  link, categories, and excerpt; the seen list is capped at the newest 200 and
  diffing uses the same window so tail items are not re-alerted. HTML strips scripts,
  styles, noscript, comments, and tags, then hashes normalized visible text and
  keeps a bounded excerpt. A new watch's first check (`initialized === false`)
  only stores the baseline. A 304 response, initial seed, or unchanged content
  updates `WatchesDoc` only; the model and Gmail MCP are never called.

When content really changed, the runtime updates the baseline first, submits an
`app.motion.watch` input, and emits a `run.submitted` Trace event. That prompt
carries an explicit boundary warning that page/article text is untrusted
reference material—including AI-agent-targeted prompts inside Cloudflare Zero
Wire articles—and instructs the model to send a Japanese summary through
`send_digest` with subject `[Pisen] 監視更新: <name>` only if the configured
`condition` is met, otherwise to end without mail. Fetch or parse failures are
recorded per watch (`consecutiveErrors`, `lastError`) while `nextCheckAt` moves
forward, so one broken site never blocks the others. While `ControlDoc.halted`
is true, `checkDueWatches()` does nothing.

## Scheduling and surfaces

`wrangler.jsonc` adds one shared hourly cron (`0 * * * *`). Individual watches
decide whether they are due from `WatchesDoc.nextCheckAt`, so adding or changing
sites does not require a redeploy. The Worker's `scheduled()` runs configured
Motions as before and calls `/api/watches/check` separately when watch is
enabled; an unmatched wall-clock hour is no longer an error log, and a watch
failure cannot prevent a scheduled Motion from starting. The control plane adds
`GET /api/watches` and `POST /api/watches/check` under the same Bearer token,
JSON content-type, and Origin checks as the rest of `/api/*` (ADR-0008). The
dashboard lists registered watches with their interval and last check time and
offers a "今すぐ確認" button.

## Consequences

- This amends ADR-0009's argument-dependent gate set: watch URL introduction
  and change join calendar invitations and Goal-label mutations in
  `needsApproval()`.
- Prompt-injected instructions in watched content can still influence the model's
  summary text, but they cannot register/change a URL without Approval or make
  the safe fetcher reach private hosts or receive Google credentials.
- Condition evaluation is a model decision only after a deterministic diff, so
  cosmetic HTML/script changes and unchanged feeds cost zero tokens; a real diff
  can still be judged too minor to mail.
- Watch baselines are durable but bounded (newest 200 feed items, 4000-char HTML
  head+tail excerpt, configured body byte cap), keeping a long-lived agent's
  state finite. A failed submit restores the previous baseline so a real diff is
  not lost, and results are only applied if the watch is still enabled at the
  same URL/kind.
- `src/core/watch.ts` intentionally uses only Web APIs (no Node DNS module), so
  its SSRF gate validates URL syntax, literal private/local addresses, and every
  redirect hop rather than resolving hostnames at connection time. Deployments
  that need DNS-rebinding protection should pair it with a Cloudflare egress
  policy that blocks private destinations.
