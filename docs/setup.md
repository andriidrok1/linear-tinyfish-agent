[← README](../README.md)

# Setup and deploy

You need:

- Node 22.12 or newer (`nvm use` picks the version in `.nvmrc`)
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) for a public HTTPS address while running locally (or deploy to Railway, below)
- a Linear workspace where you are an admin
- a TinyFish API key

The order matters: the tunnel address goes into both `.env` and the Linear app, and the server has to be running before you authorize, because Linear redirects back to it.

## 1. Start a tunnel (terminal 1)

```bash
cloudflared tunnel --url http://localhost:3000
```

Use the same port as `PORT` in `.env` (default 3000). cloudflared prints a `https://<random>.trycloudflare.com` address; keep this terminal open. The address changes every time cloudflared restarts, including after the laptop sleeps. When it changes, update `PUBLIC_URL` in `.env` and both the Webhook URL and the Redirect URIs in the Linear app. For an address that stays put, deploy to Railway.

## 2. Configure

```bash
npm install
cp .env.example .env
```

Put the tunnel address in `.env` as `PUBLIC_URL` (with `https://`, no trailing slash).

## 3. Create the Linear OAuth app

In Linear go to Settings > API > OAuth applications > Create new (https://linear.app/settings/api/applications/new).

- Application name: `TinyFish`. This is the name people type after `@`, so keep it short.
- Developer name and URL: anything real, they're only shown on the install screen.
- Redirect URIs: `<PUBLIC_URL>/oauth/callback`
- Turn on the Webhooks toggle. Webhook URL: `<PUBLIC_URL>/webhook`
- Under App events tick Agent session events. Without it nothing ever arrives. Inbox notifications and Permission changes are optional; the server ignores them.
- Public toggle: only needed to install into a workspace other than the one that owns the app. With it on, anyone who finds `<PUBLIC_URL>/oauth/authorize` can install the app and spend your TinyFish wallet, so also set `ALLOWED_ORGANIZATION_IDS` (see [Locking the server to your workspaces](internals.md#locking-the-server-to-your-workspaces)).
- Save. Copy the client ID, the client secret and the Webhook signing secret into `.env` as `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET`.

## 4. Add the TinyFish key

Create a key at https://agent.tinyfish.ai/api-keys and set `TINYFISH_API_KEY`. TinyAgent steps are paid from the TinyFish wallet; new accounts start with $8.

## 5. Run the server (terminal 2), then install

```bash
npm run dev
```

If something in `.env` is missing or wrong, the server lists every problem and exits. Once it prints `listening on :3000`, open `<PUBLIC_URL>/oauth/authorize` in the browser where you're logged into Linear and approve. Finish in that same browser within 10 minutes (the link's state is tied to a short-lived cookie). The token is saved to `TOKEN_STORE_PATH` (default `./data/tokens.json`) and refreshed on its own.

`npm run dev` restarts on every file save, and a restart cancels the TinyFish runs in flight. For a demo, `npm run build && npm start` is steadier.

## 6. Assign a bug

Create an issue, then assign it to TinyFish (it becomes the delegate, you stay the assignee), or write `@TinyFish` in a comment. The demo issue in [examples/firefox-relay-premium.md](../examples/firefox-relay-premium.md) checks a real complaint: two reviews say the Firefox Relay Premium page shows only "Join the Waitlist" and no price, without saying where they looked. Relay picks the country from the CDN's IP header, so a TinyFish proxy really changes what the page shows.

Title: `Relay Premium page shows only "Join the Waitlist" and no price`

```
Report
Two public reviews say the Firefox Relay Premium page shows only "Join the Waitlist"
buttons and no price:
- https://yeymail.com/blog/firefox-relay-limits (checked 2026-08-14)
- https://dbotmaker.io/review/firefox-relay (checked November 2026)
Neither says which country they checked from.

URL
https://relay.firefox.com/premium/

Steps
1. Open https://relay.firefox.com/premium/ in a fresh browser session.
2. Wait for the page to finish loading (prices load client-side).
3. Scroll to the plans table ("Protect your identity (and your inbox) with Firefox Relay").
4. For each paid plan (Email protection, Email & phone protection, Add VPN protection),
   note the price and currency, and whether the button says "Get…" or "Join the Waitlist".
5. Switch between monthly and yearly billing if a toggle is shown, and note both prices.
6. Read the "Relay Premium is available in…" sentence on the page.
Do not click any purchase or waitlist button and do not fill in any form.

Expected
Premium plans show a price and a way to subscribe.

Actual (as reported)
"Join the Waitlist" buttons and no price.

Countries to test
US, AU
```

The issue doesn't say where Premium is sold or whether a waitlist is intended. The agent runs US and AU, reads the page's own "available in…" sentence, and only calls the result "by design" if the page says so. It reads the buttons and never presses them. `rerun DE` adds Germany afterwards.

## Environment

| Variable | Required | Notes |
|---|---|---|
| `PUBLIC_URL` | yes | Public HTTPS base URL (`https://...`), no trailing slash |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` | yes | From the OAuth app |
| `LINEAR_WEBHOOK_SECRET` | yes | Webhook signing secret from the OAuth app |
| `TINYFISH_API_KEY` | yes | |
| `PORT` | no | Default 3000 |
| `TOKEN_STORE_PATH` | no | Default `./data/tokens.json` |
| `DEFAULT_COUNTRIES` | no | Default `US,DE`. Any of US GB CA DE FR JP AU |
| `TINYFISH_CONCURRENCY` | no | Default 2, the pay-as-you-go limit |
| `ALLOWED_ORGANIZATION_IDS` | no | Comma-separated Linear workspace ids this server serves. Unset: any workspace that installs the app. Set it if the app is Public |
| `LOG_REQUESTS` | no | Debug: set to `1` to log every incoming request |
| `TINYFISH_BASE_URL` | no | Debug: point the TinyFish client at another host (default `https://agent.tinyfish.ai`) |

## Deploying to Railway

Create a service from the repo. Railway runs `npm run build` and sets `PORT`. Set the variables above, with `PUBLIC_URL` as the Railway domain including `https://`, and put that domain into the Linear app's Redirect URIs and Webhook URL. Railway's disk is wiped on redeploy, so add a volume mounted at `/data` and set `TOKEN_STORE_PATH=/data/tokens.json`, otherwise you reinstall after every deploy. For the health check use `GET /` (it answers 200). Runs take minutes, which is why this is a long-lived Node process and not a serverless function.

A redeploy cancels the TinyFish runs in flight and tells each session to rerun, but only if the process gets time to do it. Two settings make that work:

- Start command `exec node dist/index.js`. `railway.json` sets it; if your service ignores that file, put it in Settings > Deploy > Custom Start Command. Railway runs the start command in a shell and sends SIGTERM to that shell. Without `exec` (and that includes the default `npm start`, where npm starts yet another shell) the signal stops at the shell and node is killed without running its shutdown.
- Variable `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20`. Railway's default is 0: SIGKILL right after SIGTERM. Shutdown needs up to about 16.5 s, because a run started just before the signal can take up to 15 s to report its id so it can be cancelled.

## Troubleshooting

- Nothing arrives when you assign or mention TinyFish: check that Agent session events is ticked under App events in the Linear app. Start the server with `LOG_REQUESTS=1` to see every request; if no `POST /webhook` shows up, Linear isn't sending (wrong Webhook URL, tunnel restarted with a new address, or the event box isn't ticked).
- `rejected webhook: signature mismatch` in the log: `LINEAR_WEBHOOK_SECRET` doesn't match. Re-copy the Webhook signing secret from the Linear app and restart.
- `the app isn't installed there` in the log: a webhook came from a workspace with no saved token (fresh deploy without a volume, deleted `tokens.json`, or a second workspace). Open `<PUBLIC_URL>/oauth/authorize` while logged into that workspace. The session stays silent in Linear because there is no token to reply with.
- `Port 3000 is in use`: another server is running, or set `PORT` (and restart cloudflared on the same port).
- `refused install from workspace ...` or `ignoring webhook ... not in ALLOWED_ORGANIZATION_IDS`: that workspace isn't on the list. Add the id from the log line if it should be served.
- `rejected webhook: Content-Length ... is over the 262144-byte limit` (or `body over 262144 bytes`): Linear sent a payload above the 256 KB limit (an issue with a huge description). The server answers 413 and drops it.
