# Connecting Pisen to Google

Pisen talks to Gmail, Calendar, and Tasks only through Google's own Workspace
MCP servers ([ADR-0003](./adr/0003-google-official-mcp-only.md)):

- `https://gmailmcp.googleapis.com/mcp/v1`
- `https://calendarmcp.googleapis.com/mcp/v1`
- `https://tasksmcp.googleapis.com/mcp/v1`

They authenticate with OAuth 2.0 and require an OAuth client that Google
classifies as an AI agent. There is no dynamic client registration, so this is a
one-time manual setup.

> **This step is the only one you cannot skip.** Everything else in Pisen runs
> against a fake MCP server in tests; these credentials are what make it real.

---

## 0. Before you start

You need:

- A Google account (a personal `@gmail.com` account works in practice; Google
  documents Workspace accounts, so treat consumer support as "reported, not
  promised").
- A Google Cloud project you can create resources in.
- A browser on the same machine as the CLI (for the loopback redirect).

Checkpoint: `gcloud auth list` or the Cloud console opens without errors.

---

## 1. Create (or pick) a Google Cloud project

Console: <https://console.cloud.google.com/projectcreate>

Checkpoint: the project is selected in the console's project picker.

---

## 2. Enable both the product APIs and the MCP services

Gmail needs its normal API **and** its MCP service; Calendar and Tasks need only
their MCP services.

```bash
gcloud services enable \
  gmail.googleapis.com \
  gmailmcp.googleapis.com \
  calendarmcp.googleapis.com \
  tasksmcp.googleapis.com \
  --project=YOUR_PROJECT_ID
```

Checkpoint: `gcloud services list --enabled --project=YOUR_PROJECT_ID | grep -E 'gmail|calendarmcp|tasksmcp'`
lists all four.

---

## 3. Configure the OAuth consent screen

Console: **Google Auth Platform → Branding** (or **APIs & Services → OAuth consent screen**).

- App name: `Pisen`
- User support email: your address
- Audience: **External** (Internal is unavailable on personal accounts)
- Contact email: your address

Then **Audience → Test users → Add users**: add the Google account Pisen will act for.

Then **Data Access → Add or Remove Scopes**, and paste this list under
"Manually add scopes":

```
https://www.googleapis.com/auth/gmail.readonly
https://www.googleapis.com/auth/gmail.compose
https://www.googleapis.com/auth/gmail.modify
https://www.googleapis.com/auth/calendar.calendarlist.readonly
https://www.googleapis.com/auth/calendar.events.freebusy
https://www.googleapis.com/auth/calendar.events.readonly
https://www.googleapis.com/auth/calendar.events
https://www.googleapis.com/auth/tasks.readonly
https://www.googleapis.com/auth/tasks
```

Checkpoint: all nine scopes appear in the Data Access table, and your address
appears under Test users.

> **Token lifetime trap.** While the publishing status is **Testing**, Google
> expires refresh tokens after **7 days**. Pisen will stop mid-week with an auth
> error. For personal use, switch **Publishing status** to **In production**
> (Google shows an "unverified app" warning; you are the only user, so you can
> click through it). Re-authorize afterwards.

---

## 4. Create the OAuth client

Cloudflare is the only Host ([ADR-0012](./adr/0012-cloudflare-is-the-only-host.md)),
so there is one client:

**Google Auth Platform → Clients → Create client**

- Application type: **Web application**
- Name: `Pisen Worker`
- Authorized redirect URIs:
  - `https://<your-worker-host>/oauth/callback`
  - `http://127.0.0.1:8765/callback` (used once, below, to mint the refresh token)
- **Select "Use this client for an AI-powered agent".**

Copy the **Client ID** and **Client secret**.

Checkpoint: the client's row in the Clients table shows the agent flag. A client
without it is refused by the MCP servers with `403` / "caller does not have
permission", no matter which scopes were granted.

---

## 5. Mint the refresh token

```bash
export GOOGLE_CLIENT_ID="....apps.googleusercontent.com"
export GOOGLE_CLIENT_SECRET="..."
npm run google-auth -- --out .pisen/worker-tokens.json
```

Pisen prints a URL, waits on `127.0.0.1:8765`, and exchanges the code for a
**refresh token**, written to `.pisen/worker-tokens.json` with mode `0600`.

Checkpoint: the browser says "Pisen の認可が完了しました", the command prints
`refresh token を保存しました`, and `.pisen/worker-tokens.json` contains a
`refresh_token`.

If Google shows `invalid_grant` later, the refresh token is gone (revoked, or the
7-day Testing expiry). Remove Pisen at <https://myaccount.google.com/permissions>
and run `npm run google-auth` again.

If you already minted a token before Google Tasks support was added, run
`npm run google-auth` again and update `GOOGLE_REFRESH_TOKEN`: the old token has
no Tasks scope, so the `tasks` MCP server cannot connect. Gmail and Calendar
keep working until then — the Worker logs the optional `tasks` failure and omits
its tools. The access-token cache and Tasks reconnect throttle are keyed by the
refresh token fingerprint, so updating the secret invalidates both immediately.

---

## 6. Deploy the Worker

```bash
npx wrangler secret put GOOGLE_CLIENT_ID        # the Web client id
npx wrangler secret put GOOGLE_CLIENT_SECRET    # the Web client secret
npx wrangler secret put GOOGLE_REFRESH_TOKEN    # jq -r .refresh_token .pisen/worker-tokens.json
npx wrangler secret put PISEN_TOKEN            # protects the dashboard/API
npx wrangler secret put PISEN_CALLBACK         # https://<your-worker-host>
npx wrangler secret put PISEN_CONFIG           # JSON string; model.id must be a Workers AI id (e.g. @cf/...)
npx wrangler deploy
```

`PISEN_CONFIG` configures the deployed Worker, which uses Workers AI through the
`AI` binding. Set `model.id` to a Workers AI model id (for example `@cf/...` or
an AI Gateway catalog id). The example's `gpt-5.4-mini` is an OpenAI model id
for the local `npm run eval` CLI, which reads `pisen.config.json` and calls
OpenAI directly (ADR-0012); do not copy that id into `PISEN_CONFIG` unchanged.

A Worker cannot show a browser, so it cannot re-consent on its own: if the
refresh token is revoked, repeat `npm run google-auth` and the
`GOOGLE_REFRESH_TOKEN` secret.

The Worker mints access tokens from the refresh token in
`src/hosts/worker/google-provider.ts` and caches them in the Durable Object's
storage.

---

## 7. Prove it works, end to end

```bash
curl -s "https://<your-worker-host>/api/motion" -X POST \
  -H "authorization: Bearer $PISEN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"motion":"digest"}'
sleep 5
curl -s "https://<your-worker-host>/api/transcript" \
  -H "authorization: Bearer $PISEN_TOKEN" | head -c 600
```

Checkpoint: the transcript shows `gmail__search_threads`, a `send_digest` call,
and — because the digest goes to your own address — exactly one message in your
inbox titled `[Pisen] 今日のダイジェスト`.

If instead you see `403` / "caller does not have permission":

1. The client is missing the **AI-powered agent** flag (step 4).
2. A scope is missing (step 3).
3. `gmailmcp.googleapis.com` is not enabled (step 2).

For Google Tasks, check `tasksmcp.googleapis.com` is enabled and the refresh
token was minted after the `tasks` scopes were added.

---

## Checklist

- [ ] Project created and selected
- [ ] `gmail.googleapis.com`, `gmailmcp.googleapis.com`, `calendarmcp.googleapis.com`, `tasksmcp.googleapis.com` enabled
- [ ] Consent screen configured, your address is a test user
- [ ] Nine scopes added under Data Access
- [ ] Publishing status is **In production** (otherwise refresh tokens last 7 days)
- [ ] Web application client created with **Use this client for an AI-powered agent**
- [ ] `npm run google-auth` completed, `.pisen/worker-tokens.json` written
- [ ] Worker deployed and `POST /api/motion {"motion":"digest"}` produced one message in your inbox
