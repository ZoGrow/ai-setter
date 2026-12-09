/**
 * Chat with the setter in your terminal, as if you were a lead texting in.
 * Uses the real Claude model and a fake calendar, so nothing touches GHL.
 *
 *   ANTHROPIC_API_KEY=sk-... npm run simulate
 */
import readline from "node:readline/promises";
import { DateTime } from "luxon";
import { ClaudeAgent } from "../src/agent.js";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/db.js";
import { Setter } from "../src/setter.js";
import { FakeGhl } from "../test/fakes.js";

const cfg = loadConfig({
  GHL_TOKEN: "sim",
  GHL_LOCATION_ID: "sim",
  GHL_CALENDAR_IDS: "cal",
  WEBHOOK_SECRET: "simulation-secret-0000",
  ADMIN_SECRET: "simulation-secret-0000",
  REPLY_DEBOUNCE_SECONDS: "0",
  REPLY_DELAY_MAX_SECONDS: "0",
  ...process.env,
});
const tz = cfg.BUSINESS_TIMEZONE;
const ghl = new FakeGhl();
ghl.contacts.set("lead", { id: "lead", firstName: "John", phone: "+15550001111", timezone: tz, tags: [] });
ghl.appointments.push({
  id: "appt",
  calendarId: "cal",
  contactId: "lead",
  appointmentStatus: "noshow",
  startTime: DateTime.now().setZone(tz).minus({ days: 1 }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 }).toISO()!,
});
// Open slots: weekdays 9-5 on the hour, with some already taken.
const slots: Record<string, string[]> = {};
for (let d = 0; d < 14; d++) {
  const day = DateTime.now().setZone(tz).plus({ days: d }).startOf("day");
  if (day.weekday > 5) continue;
  slots[day.toISODate()!] = [9, 10, 11, 13, 14, 15, 16].filter((h) => (h + d) % 3 !== 0).map((h) => day.set({ hour: h }).toISO()!);
}
ghl.slots.cal = slots;

const store = new Store(":memory:");
const setter = new Setter(cfg, store, ghl, new ClaudeAgent(cfg), () => {});
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
console.log(`You're "John", who missed a call yesterday. Text the setter (Ctrl+C to quit).\n`);
let sentSoFar = 0;
for (;;) {
  const msg = await rl.question("John: ");
  if (!msg.trim()) continue;
  await setter.handleInbound({ contactId: "lead", body: msg, messageId: String(Math.random()) });
  await setter.processDue();
  const out = ghl.sent.slice(sentSoFar);
  sentSoFar = ghl.sent.length;
  for (const m of out) console.log(`${cfg.SETTER_NAME}: ${m.message}`);
  if (!out.length) console.log("(no reply)");
  const c = store.get("lead")!;
  if (c.status !== "active") console.log(`  [status: ${c.status}${c.booked_start ? `, moved to ${c.booked_start}` : ""}${c.handoff_reason ? `, ${c.handoff_reason}` : ""}]`);
}
