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

- It only replies to contacts with an **open opportunity in your reschedule pipeline stage** (`RESCHEDULE_STAGE_NAMES`, e.g. `Reschedule`), and never to closed clients (a won opportunity, or any opportunity in a stage named in `CLOSED_STAGE_NAMES`, default `Closed, Closed Won, Won`). If it can't read the pipeline, it stays silent.
- It only replies to contacts with an appointment on the calendars you list (`GHL_CALENDAR_IDS`), either upcoming or in the last 30 days. Everyone else is ignored.
- It only pitches times that GHL's free-slots API returns, at least 2 hours out (`MIN_NOTICE_HOURS`). Right before booking it re-checks the calendar. After moving the appointment, it reads it back from GHL to confirm the change saved before telling the lead they're set.
- It stays silent on texts that aren't about rescheduling, and leaves them for you.
- It **hands off to you** on pricing or service questions, complaints, confusion, requests for a person, or anything it's unsure of. It also hands off after 8 AI replies with no booking (`MAX_AI_REPLIES`). A handoff tags the contact `ai-handoff`, adds a note, and pings `ALERT_WEBHOOK_URL` if you set one. Remove the tag to let the AI reply again.
- When the AI takes over a reschedule, it removes the lead from the workflows in `REMINDER_WORKFLOW_IDS` (e.g. your appointment reminder workflow), so they stop getting reminders for the old time. The workflow ID is in the URL when you edit the workflow.
- Tag any contact `ai-pause` to keep the AI off them.
- Several quick texts in a row get one reply (15 second wait), and a retried webhook never causes a double text.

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

**Optional, recommended:** a second workflow, **AI Setter: reschedule stage**, so that moving a lead into Reschedule Intent makes the AI answer the text they already sent:

- **Trigger:** *Pipeline Stage Changed*, filtered to your pipeline and the **Reschedule Intent** stage.
- **Settings:** turn on **Allow re-entry**.
- **Action:** *Custom Webhook*, `POST` to `https://<your-domain>/webhooks/ghl/stage`, header `x-setter-key` = your `WEBHOOK_SECRET`, raw body `{"contact_id": "{{contact.id}}"}`.

It only replies if the lead's newest text is from them and less than 72 hours old (`STAGE_TRIGGER_MAX_AGE_HOURS`).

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
| `RESCHEDULE_STAGE_NAMES` | | Pipeline stage name(s) the AI may reply to, comma-separated |
| `CLOSED_STAGE_NAMES` | `Closed,Closed Won,Won` | Never reply to contacts with an opportunity in these stages |
| `SKIP_WON_CLIENTS` | `true` | Never reply to contacts with a won opportunity |
| `REMINDER_WORKFLOW_IDS` | | Workflow IDs to remove the lead from when the AI takes over |
| `MIN_NOTICE_HOURS` | `2` | Never pitch a time sooner than this |
| `SLOT_LOOKAHEAD_DAYS` | `14` | How far ahead to look for open times |
| `APPOINTMENT_LOOKBACK_DAYS` | `30` | How old a missed appointment can be and still get a reply |
| `MAX_AI_REPLIES` | `8` | Hand off after this many replies with no booking |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | `claude-opus-5-5` / `medium` | Model and how hard it thinks |
| `DRY_RUN` | `false` | Log instead of texting and moving appointments |

## Development

```
npm install
npm test          # 32 tests, uses a fake GHL and a scripted model
npm run build     # type check
```

Code map: `src/setter.ts` (rules, booking checks, handoff), `src/agent.ts` (prompt and Claude tool loop), `src/ghl.ts` (GHL API), `src/server.ts` (webhook), `src/db.ts` (SQLite state).
