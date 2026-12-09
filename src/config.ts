import { z } from "zod";

const csv = (def = "") =>
  z
    .string()
    .default(def)
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const schema = z.object({
  PORT: z.coerce.number().default(3000),
  DATABASE_PATH: z.string().default("./data/setter.db"),

  // GoHighLevel sub-account (Private Integration Token)
  GHL_TOKEN: z.string().min(1, "GHL_TOKEN is required"),
  GHL_LOCATION_ID: z.string().min(1, "GHL_LOCATION_ID is required"),
  GHL_API_BASE: z.string().default("https://services.leadconnectorhq.com"),
  GHL_API_VERSION: z.string().default("v3"),
  // The calendars the setter is allowed to read and move appointments on.
  GHL_CALENDAR_IDS: csv().refine((a) => a.length > 0, "GHL_CALENDAR_IDS needs at least one calendar id"),
  // Optional: the number texts go out from. GHL uses the sub-account default if blank.
  GHL_FROM_NUMBER: z.string().optional(),

  // Shared secret the GHL webhook actions must send (header x-setter-key or ?key=).
  WEBHOOK_SECRET: z.string().min(16, "WEBHOOK_SECRET must be at least 16 characters"),
  // Secret for the /admin endpoints.
  ADMIN_SECRET: z.string().min(16, "ADMIN_SECRET must be at least 16 characters"),

  // Claude
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_MODEL: z.string().default("claude-opus-5-5"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),

  // Business voice and rules
  BUSINESS_NAME: z.string().default("our team"),
  SETTER_NAME: z.string().default("Zack"),
  MEETING_DESCRIPTION: z.string().default("Zoom call"),
  // Used when the contact has no timezone in GHL. Times are pitched in this zone, e.g. "3 PM CST".
  BUSINESS_TIMEZONE: z.string().default("America/Chicago"),
  // Never pitch a time sooner than this many hours from now.
  MIN_NOTICE_HOURS: z.coerce.number().min(0).default(2),
  // How many days ahead to look for open times.
  SLOT_LOOKAHEAD_DAYS: z.coerce.number().min(1).max(30).default(14),
  // Only reply to contacts with an appointment on the calendars above that is upcoming,
  // or that started within this many days (missed / cancelled calls).
  APPOINTMENT_LOOKBACK_DAYS: z.coerce.number().min(1).default(14),
  // Max AI replies in one reschedule conversation before it hands off to a human.
  MAX_AI_REPLIES: z.coerce.number().default(8),
  // Only leads created in GHL this calendar month (resets on the 1st). Set false to turn off.
  ONLY_THIS_MONTHS_LEADS: z.string().default("true").transform((v) => v.trim().toLowerCase() !== "false"),
  KICKOFF_MAX: z.coerce.number().default(15),
  // Wait a random time between these two (seconds) after the lead's latest text before replying,
  // so it reads like a person and several quick texts get one answer.
  REPLY_DEBOUNCE_SECONDS: z.coerce.number().default(120),
  REPLY_DELAY_MAX_SECONDS: z.coerce.number().default(240),
  // Optional. If set, only reply to contacts with an OPEN opportunity in one of these stages, and text leads first
  // when the team moves them there. Leave empty (default) to let the AI decide from the text itself. Needs the opportunities.readonly scope.
  RESCHEDULE_STAGE_NAMES: csv(),
  // Never reply to contacts with an opportunity in any of these stages (names, case-insensitive), whatever its status.
  CLOSED_STAGE_NAMES: csv("Closed,Closed Won,Won,Follow Ups,Follow Up"),
  // Never reply to contacts with a won (closed) opportunity. Needs the opportunities.readonly scope.
  SKIP_WON_CLIENTS: z
    .string()
    .default("true")
    .transform((v) => v.toLowerCase() !== "false"),
  // Workflow ids to pull a lead out of as soon as the AI starts handling their reschedule
  // (e.g. the appointment reminder workflow, so they don't get "we're joining the call" for the old time).
  REMINDER_WORKFLOW_IDS: csv(),
  // Contacts with any of these tags are never answered by the AI.
  PAUSE_TAGS: csv("ai-pause,ai-handoff"),

  // Optional: POST a JSON alert here on every handoff (Slack incoming webhook, Zapier, etc).
  ALERT_WEBHOOK_URL: z.string().url().optional().or(z.literal("").transform(() => undefined)),

  // Set to "true" to log texts instead of sending them (safe testing against the live sub-account).
  DRY_RUN: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${msg}`);
  }
  return parsed.data;
}
