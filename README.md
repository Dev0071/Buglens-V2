# Buglens

**When Sentry reports a new error, Buglens finds the commit that caused it and posts the root cause to Slack.**

It reads the code that was actually deployed, ranks the commits in that deploy by whether they touched the crashing lines, then lets an AI agent check the hypothesis in the code: reading callers, blaming lines, inspecting diffs. The answer names a suspect commit only when the code supports it, and every cited line is one the agent actually looked at.

Self-hosted. Bring your own Anthropic API key. Your code goes to your LLM provider and nowhere else.

```
🔴 TypeError: Cannot read properties of undefined (reading 'profile')
   production · acme/web · confidence 85%

   Crashed at        src/users/service.ts:45
   Likely introduced by  a1b2c3d "Cache user lookups in getDisplayName" by Priya — PR #412

   Root cause
   The caching change removed the `if (!user)` guard. For unknown ids,
   findUserById returns undefined — which is also cached — so user.profile throws.

   Fix
   Restore the not-found guard before caching, and don't cache undefined.

   [View investigation]
```

## How it works

1. **Sentry alert → webhook.** Buglens stores the event. The same issue is investigated at most once per day.
2. **Deployed code.** It works out which commit was running: from deploy tracking, a SHA in the release name, or the default branch at the time of the error. It then reads the repo at that commit from a local clone.
3. **Suspects.** Commits that shipped in the breaking deploy (or in the last 14 days) and touched files in the stack trace are ranked by `git blame` overlap with the crashing lines.
4. **Investigation.** An agent gets the error, the crash-site code and the suspect diffs. It has a small budget of tool calls (`read_file`, `grep`, `git_blame`, `git_log`, `show_commit`) to confirm the cause, including in files outside the stack trace.
5. **Answer.** Root cause, suspect commit (or none), fix and the evidence lines go to Slack and to a page showing everything the agent checked. 👍/👎 on that page is how accuracy gets tracked.

## Setup (5 minutes)

You need Docker, an [Anthropic API key](https://console.anthropic.com/), and a GitHub token with **Contents: read** on the repo (not needed for public repos).

```bash
git clone https://github.com/<you>/buglens && cd buglens
cp .env.example .env     # fill in the required values
docker compose up -d
```

Open http://localhost:3000 and sign in with your `BUGLENS_ADMIN_TOKEN`.

### Connect Sentry

1. In Sentry, go to **Settings → Developer Settings → Custom Integrations → Create New Integration → Internal Integration**.
2. Set the **Webhook URL** to `https://<your-buglens-host>/api/webhooks/sentry` and turn on **Alert Rule Action**.
3. Copy the integration's **Client Secret** into `SENTRY_WEBHOOK_SECRET`.
4. In an alert rule (e.g. "A new issue is created"), add the action **Send a notification via** your integration.

Buglens has to be reachable from Sentry. On a laptop, use a tunnel such as `cloudflared tunnel --url http://localhost:3000`.

### Connect Slack (optional)

Create an [incoming webhook](https://api.slack.com/messaging/webhooks) for your channel and set `SLACK_WEBHOOK_URL`.

### Track deploys (recommended)

With deploy history, suspects come from exactly the commits that shipped in the deploy that broke. Add this to your deploy workflow:

```bash
curl -fsS -X POST "$BUGLENS_URL/api/deploys" \
  -H "Authorization: Bearer $BUGLENS_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"repo\":\"acme/web\",\"sha\":\"$GITHUB_SHA\",\"environment\":\"production\"}"
```

Without it, Buglens uses a SHA in the Sentry release name if there is one (e.g. `web@1a2b3c4d`), otherwise the default branch at the time of the error.

## Cost and limits

- Each investigation is a few model calls. The web page shows the estimated cost of each run.
- Spend guards: `BUGLENS_MAX_RCAS_PER_HOUR` (default 20), one investigation per Sentry issue per `BUGLENS_ISSUE_COOLDOWN_HOURS` (default 24), and `BUGLENS_MAX_TOOL_CALLS` per investigation (default 8).
- Built for JavaScript/TypeScript stack traces and GitHub repos today. Other languages mostly work, since the analysis is git-based, but they are untested.

## Measuring accuracy

```bash
npm run eval -- --real --dry    # real reported errors: crash frame + suspect ranking, no API calls
npm run eval -- --real          # full investigation, graded against the maintainers' real fix
npm run harvest -- --repo Automattic/mongoose --package mongoose   # collect more real cases
```

Real cases come from closed GitHub issues with stack traces, pinned to the release the reporter ran, with the actual fix as ground truth. [eval/README.md](eval/README.md) covers harvesting, reviewing and the launch gate.

## Run it locally

No Sentry project needed. You can replay a real error from the eval set.

```bash
# 1. Postgres + Redis (Docker Desktop running)
docker compose up -d postgres redis

# 2. Config: start from the example (move any old .env aside first)
[ -f .env ] && mv .env .env.old
cp .env.example .env
#    set BUGLENS_ADMIN_TOKEN (openssl rand -hex 24) and ANTHROPIC_API_KEY
#    set GITHUB_REPO to the repo of the case you'll replay, e.g. Automattic/mongoose
#    leave SENTRY_WEBHOOK_SECRET empty (the webhook then accepts ?token=)

# 3. Install, migrate, run
npm install && npm --prefix web install
npm run migrate
npm run dev                  # API + worker on :3000
npm run dev:web              # optional: UI with hot reload on :3001

# 4. Send an error the way Sentry would
npm run send-event -- --case Automattic-mongoose-15642
```

The last command prints a link to the investigation. Open it and sign in with your `BUGLENS_ADMIN_TOKEN`.

`npm run build` bundles the UI so `:3000` serves it too. `npm test` runs the unit tests. Set `TEST_DATABASE_URL` to also run the Postgres integration test.
