# AI Setter for GoHighLevel

An AI appointment setter that answers leads who text back to reschedule their Zoom call. It pitches the closest open time on your GHL calendar, and when the lead says yes, it moves their existing appointment to that time.

```
Lead:  hey sorry I missed the call, can we reschedule?
AI:    Hey John, no worries, we can do tomorrow at 3 PM CST, does that work?
Lead:  can't do tomorrow, friday?
AI:    Got you. Friday at 10 AM CST work?
Lead:  yep
AI:    Perfect, you're all set for Fri at 10 AM CST. Talk then!
        -> appointment moved on the GHL calendar, contact tagged ai-rescheduled
```

Your existing GHL no-show sequence keeps doing the outreach. This only handles the replies.

## What it will and won't do

- Nobody has to do anything: when a lead with an appointment texts about rescheduling, the AI takes over. Texts about anything else are left for the team.
- It never replies to closed clients or follow-ups: a won opportunity, or any opportunity in a stage named in `CLOSED_STAGE_NAMES` (default `Closed, Closed Won, Won, Follow Ups, Follow Up`; spacing, dashes and capitals don't matter). If it can't read the pipeline, it stays silent.
- Optional: set `RESCHEDULE_STAGE_NAMES` to restrict it to leads in that stage. Then moving a lead into the stage also makes the AI text them first (checked every 2 minutes).
- It only replies to contacts with an appointment on the calendars you list (`GHL_CALENDAR_IDS`), either upcoming or in the last 30 days. Everyone else is ignored.
- It only pitches times that GHL's free-slots API returns, at least 2 hours out (`MIN_NOTICE_HOURS`). Right before booking it re-checks the calendar. After moving the appointment, it reads it back from GHL to confirm the change saved before telling the lead they're set.
- It stays silent on texts that aren't about rescheduling, and leaves them for you.
- It **hands off to you** on pricing or service questions, complaints, confusion, requests for a person, or anything it's unsure of. It also hands off after 8 AI replies with no booking (`MAX_AI_REPLIES`). A handoff tags the contact `ai-handoff`, adds a note, and pings `ALERT_WEBHOOK_URL` if you set one. Remove the tag to let the AI reply again.
- When the AI takes over a reschedule, it removes the lead from the workflows in `REMINDER_WORKFLOW_IDS` (e.g. your appointment reminder workflow), so they stop getting reminders for the old time. The workflow ID is in the URL when you edit the workflow.
- Tag any contact `ai-pause` to keep the AI off them.
- It waits a random 2 to 4 minutes before replying (`REPLY_DEBOUNCE_SECONDS` to `REPLY_DELAY_MAX_SECONDS`) so it reads like a person, and several quick texts in a row get one reply, and a retried webhook never causes a double text.

## Setup

### 1. GHL: create a Private Integration token

In the sub-account, go to **Settings > Private Integrations > Create new integration**. Give it these scopes:

- `contacts.readonly`, `contacts.write`
- `conversations.readonly`, `conversations/message.readonly`, `conversations/message.write`
- `calendars.readonly`, `calendars/events.readonly`, `calendars/events.write`
- `opportunities.readonly` (for the pipeline stage check)

Copy the token into `GHL_TOKEN`. The **Location ID** is under Settings > Business Profile; put it in `GHL_LOCATION_ID`.

### 2. Find your calendar IDs

Open **Calendars > Calendar Settings** and edit each of the two calendars. The ID is in the page URL. Put both in `GHL_CALENDAR_IDS`, separated by a comma.

### 3. Deploy the server

Any host that runs Docker and keeps a small disk works. On Railway:

1. **New Project > Deploy from GitHub repo**, and pick this repo.
2. Add a **Volume** mounted at `/data`.
3. Add the variables from `.env.example` under **Variables**. Keep `DRY_RUN=true` for now.
4. Under **Settings > Networking**, generate a public domain. Check that `https://<your-domain>/health` returns `{"ok":true}`.

### 4. GHL: forward replies to the server

Create a workflow, **AI Setter: forward replies**:

- **Trigger:** *Customer Replied*, with reply channel set to **SMS**.
- **Settings:** turn on **Allow re-entry**.
- **Action:** *Custom Webhook*
  - Method `POST`, URL `https://<your-domain>/webhooks/ghl/inbound`
  - Header `x-setter-key` = your `WEBHOOK_SECRET`
  - Body: `contact_id` = `{{contact.id}}`, `message` = `{{message.body}}`

That's the whole workflow. No waits, no branches.



In your **no-show sequence workflow**, turn on **Stop on response** (or add a "Customer Replied: remove from workflow" goal), so the sequence stops texting once the AI is talking to the lead.

### 5. Test, then go live

With `DRY_RUN=true`, the server does everything except send texts and change GHL. Have a test contact with a no-show appointment text your number, then check the server logs for `[DRY_RUN] SMS to ...` and `[DRY_RUN] would move appointment ...`. When the replies look right, set `DRY_RUN=false`.

You can also chat with the AI in your terminal against a fake calendar:

```
npm install
ANTHROPIC_API_KEY=sk-ant-... npm run simulate
```

## Seeing what it's doing

- `GET /admin/conversations?key=<ADMIN_SECRET>` lists recent conversations and their status (`active`, `booked`, `handoff`, `not_interested`, `ignored`).
- `GET /admin/conversations/<contactId>?key=<ADMIN_SECRET>` shows one conversation's texts.
- Every booking and handoff also leaves a note on the GHL contact.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `SETTER_NAME`, `BUSINESS_NAME` | | Who the AI says it is |
| `BUSINESS_TIMEZONE` | `America/Chicago` | Used when the contact has no timezone in GHL |
| `RESCHEDULE_STAGE_NAMES` | (empty) | Optional: only reply to leads in these stages, and text leads first when moved there |
| `CLOSED_STAGE_NAMES` | `Closed,Closed Won,Won,Follow Ups,Follow Up` | Never reply to contacts with an opportunity in these stages |
| `SKIP_WON_CLIENTS` | `true` | Never reply to contacts with a won opportunity |
| `REMINDER_WORKFLOW_IDS` | | Workflow IDs to remove the lead from when the AI takes over |
| `MIN_NOTICE_HOURS` | `2` | Never pitch a time sooner than this |
| `SLOT_LOOKAHEAD_DAYS` | `14` | How far ahead to look for open times |
| `APPOINTMENT_LOOKBACK_DAYS` | `14` | How old a missed appointment can be and still get a reply |
| `ONLY_THIS_MONTHS_LEADS` | `true` | Only leads created in GHL this calendar month (resets on the 1st) |
| `MAX_AI_REPLIES` | `8` | Hand off after this many replies with no booking |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | `claude-opus-5-5` / `medium` | Model and how hard it thinks |
| `DRY_RUN` | `false` | Log instead of texting and moving appointments |

## Development

```
npm install
npm test          # 34 tests, uses a fake GHL and a scripted model
npm run build     # type check
```

Code map: `src/setter.ts` (rules, booking checks, handoff), `src/agent.ts` (prompt and Claude tool loop), `src/ghl.ts` (GHL API), `src/server.ts` (webhook), `src/db.ts` (SQLite state).
