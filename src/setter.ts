import { DateTime } from "luxon";
import type { Config } from "./config.js";
import type { Convo, Store } from "./db.js";
import type { Appointment, Contact, GhlApi } from "./ghl.js";
import type { AgentActions, AgentContext, AgentResult, FindArgs, OpenTime, TranscriptLine } from "./agent.js";
import { humanTime, leadZone, localDate, partOfDay } from "./time.js";

export interface Agent {
  run(ctx: AgentContext, actions: AgentActions, now?: number): Promise<AgentResult>;
}

export interface InboundEvent {
  contactId: string;
  body: string;
  messageId?: string;
  conversationId?: string;
  dateAdded?: string;
  messageType?: string;
}

export const HANDOFF_TAG = "ai-handoff";
export const BOOKED_TAG = "ai-rescheduled";

type Log = (msg: string, extra?: Record<string, unknown>) => void;
const defaultLog: Log = (msg, extra) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

export class Setter {
  private locks = new Map<string, Promise<unknown>>();
  private conversationIds = new Map<string, string>();

  constructor(
    private cfg: Config,
    private store: Store,
    private ghl: GhlApi,
    private agent: Agent,
    private log: Log = defaultLog,
    private clock: () => number = Date.now,
  ) {}

  /** Serialize all work per contact so two webhooks never produce two replies. */
  private withLock<T>(contactId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(contactId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(contactId, next);
    void next.finally(() => {
      if (this.locks.get(contactId) === next) this.locks.delete(contactId);
    }).catch(() => {});
    return next;
  }

  /** Called from the webhook. Fast: records the text and schedules a reply. */
  async handleInbound(ev: InboundEvent): Promise<"queued" | "duplicate" | "ignored"> {
    if (ev.messageType && !/sms/i.test(ev.messageType)) return "ignored";
    const body = (ev.body ?? "").trim();
    if (!ev.contactId || !body) return "ignored";
    const now = this.clock();
    // Without a message id, treat the same text from the same contact within one minute as a webhook retry.
    const dedupeKey = ev.messageId
      ? `msg:${ev.messageId}`
      : `msg:${ev.contactId}:${ev.dateAdded ?? Math.floor(now / 60_000)}:${body}`;
    if (!this.store.markSeen(dedupeKey, now)) return "duplicate";
    if (ev.conversationId) this.conversationIds.set(ev.contactId, ev.conversationId);

    return this.withLock(ev.contactId, async () => {
      this.store.addMessage({ contact_id: ev.contactId, direction: "inbound", body, created_at: now });
      const min = this.cfg.REPLY_DEBOUNCE_SECONDS;
      const max = Math.max(min, this.cfg.REPLY_DELAY_MAX_SECONDS);
      const due = now + Math.round((min + Math.random() * (max - min)) * 1000);
      const cur = this.store.get(ev.contactId);
      if (!cur) {
        this.store.put({
          contact_id: ev.contactId,
          appointment_id: null,
          calendar_id: null,
          status: "active",
          reply_due_at: due,
          kickoff: 0,
          ai_replies: 0,
          pitched_start: null,
          booked_start: null,
          handoff_reason: null,
          created_at: now,
          updated_at: now,
        });
      } else if (cur.status === "active") {
        this.store.update(ev.contactId, { reply_due_at: due, kickoff: 0 }, now);
      } else {
        // A finished conversation re-opens on a new text (they may want to move it again).
        // Handoffs stay closed while the contact still has the handoff tag; checked at reply time.
        this.store.update(
          ev.contactId,
          { status: "active", reply_due_at: due, kickoff: 0, ai_replies: cur.status === "handoff" ? cur.ai_replies : 0, pitched_start: null },
          now,
        );
      }
      this.log("inbound queued", { contactId: ev.contactId });
      return "queued" as const;
    });
  }

  /**
   * Called when a lead is moved into the reschedule stage. If their newest text hasn't been answered,
   * the AI replies to it right away instead of waiting for another text.
   */
  async handleStageChange(contactId: string): Promise<"queued"> {
    const now = this.clock();
    return this.withLock(contactId, async () => {
      const cur = this.store.get(contactId);
      const due = now + 2000;
      if (!cur) {
        this.store.put({
          contact_id: contactId,
          appointment_id: null,
          calendar_id: null,
          status: "active",
          reply_due_at: due,
          kickoff: 1,
          ai_replies: 0,
          pitched_start: null,
          booked_start: null,
          handoff_reason: null,
          created_at: now,
          updated_at: now,
        });
      } else if (cur.status !== "handoff") {
        this.store.update(contactId, { status: "active", reply_due_at: due, kickoff: 1, ai_replies: cur.status === "active" ? cur.ai_replies : 0 }, now);
      }
      this.log("stage change queued", { contactId });
      return "queued" as const;
    });
  }

  /**
   * Checks the reschedule stage every couple of minutes and hands newly moved leads to the AI.
   * On the very first run it only records who is already there, so it never blasts the existing stage.
   */
  async pollRescheduleStage(): Promise<void> {
    if (this.cfg.RESCHEDULE_STAGE_NAMES.length === 0) return;
    const ids = await this.stageIds(this.cfg.RESCHEDULE_STAGE_NAMES);
    const firstRun = this.store.markSeen("stagepoll:initialized", this.clock());
    for (const stageId of ids) {
      for (const opp of await this.ghl.getOpportunitiesInStage(stageId)) {
        const contactId = opp.contactId ?? opp.contact?.id;
        if (!contactId) continue;
        const isNew = this.store.markSeen(`stage:${opp.id}:${stageId}`, this.clock());
        if (isNew && !firstRun) await this.handleStageChange(contactId);
      }
    }
  }

  /**
   * One-off: have the AI pick up every lead currently in the named stage(s). Each one goes through
   * the normal checks (closed / follow-ups / pause tags / appointment on the calendar) before anything is sent.
   */
  async stageContacts(stageNames: string[]): Promise<Set<string>> {
    const ids = await this.stageIds(stageNames);
    const contacts = new Set<string>();
    for (const stageId of ids) {
      for (const opp of await this.ghl.getOpportunitiesInStage(stageId)) {
        const contactId = opp.contactId ?? opp.contact?.id;
        if (contactId) contacts.add(contactId);
      }
    }
    if (!this.cfg.ONLY_THIS_MONTHS_LEADS) return contacts;
    const recent = new Set<string>();
    for (const id of contacts) {
      const c = await this.ghl.getContact(id).catch(() => null);
      if (c && this.isThisMonthsLead(c)) recent.add(id);
    }
    return recent;
  }

  /** True if the lead was created in GHL this calendar month (business time zone). Unknown date = no. */
  isThisMonthsLead(contact: Contact): boolean {
    if (!this.cfg.ONLY_THIS_MONTHS_LEADS) return true;
    if (!contact.dateAdded) return false;
    const added = DateTime.fromISO(contact.dateAdded, { zone: this.cfg.BUSINESS_TIMEZONE });
    const monthStart = DateTime.fromMillis(this.clock(), { zone: this.cfg.BUSINESS_TIMEZONE }).startOf("month");
    return added.isValid && added >= monthStart;
  }

  /** Lists who a kickoff would text, by name, without queuing anything. */
  async previewStage(stageNames: string[]): Promise<{ id: string; name: string }[]> {
    const out: { id: string; name: string }[] = [];
    for (const id of await this.stageContacts(stageNames)) {
      const c = await this.ghl.getContact(id).catch(() => null);
      out.push({ id, name: [c?.firstName, c?.lastName].filter(Boolean).join(" ") || "(no name)" });
    }
    return out;
  }

  async kickoffStage(stageNames: string[]): Promise<string[]> {
    const contacts = await this.stageContacts(stageNames);
    // Safety: a stage with this many leads means the filter went wrong. Never blast a big list.
    if (contacts.size > this.cfg.KICKOFF_MAX) {
      throw new Error(`refusing: ${contacts.size} leads found, more than the limit of ${this.cfg.KICKOFF_MAX}. Nothing was queued.`);
    }
    // Spread the texts out (about 1-3 minutes apart) so they don't all land at once.
    let offset = 0;
    for (const contactId of contacts) {
      await this.handleStageChange(contactId);
      this.store.update(contactId, { reply_due_at: this.clock() + 2000 + offset });
      offset += 60_000 + Math.random() * 120_000;
    }
    this.log("kickoff stage", { stages: stageNames, contacts: [...contacts] });
    return [...contacts];
  }

  /** Cancels every follow-up that a kickoff queued and hasn't sent yet. Returns how many were cancelled. */
  cancelKickoffs(): number {
    return this.store.cancelKickoffs(this.clock());
  }

  /** Called by the scheduler every few seconds. */
  async processDue(): Promise<void> {
    const due = this.store.dueReplies(this.clock());
    await Promise.all(
      due.map((c) =>
        this.withLock(c.contact_id, () => this.reply(c.contact_id)).catch((e) =>
          this.log("reply failed", { contactId: c.contact_id, error: String(e) }),
        ),
      ),
    );
  }

  private async reply(contactId: string): Promise<void> {
    const now = this.clock();
    const convo = this.store.get(contactId);
    if (!convo || convo.status !== "active" || !convo.reply_due_at || convo.reply_due_at > now) return;
    // Claim the reply first so a crash mid-way can't cause a double text on restart.
    const kickoff = convo.kickoff === 1;
    this.store.update(contactId, { reply_due_at: null, kickoff: 0 }, now);

    const contact = await this.ghl.getContact(contactId);
    const tags = contact.tags.map((t) => t.toLowerCase());
    if (this.cfg.PAUSE_TAGS.some((p) => tags.includes(p.toLowerCase()))) {
      const status = tags.includes(HANDOFF_TAG) ? "handoff" : convo.status;
      this.store.update(contactId, { status }, now);
      this.log("skipped: paused by tag", { contactId });
      return;
    }
    if (contact.dnd) {
      this.store.update(contactId, { status: "ignored" }, now);
      this.log("skipped: contact is DND", { contactId });
      return;
    }

    if (!this.isThisMonthsLead(contact)) {
      this.store.update(contactId, { status: "ignored" }, now);
      this.log("skipped: lead wasn't created this month", { contactId, dateAdded: contact.dateAdded });
      return;
    }

    const gate = await this.pipelineGate(contactId);
    if (gate) {
      this.store.update(contactId, { status: "ignored" }, now);
      this.log(`skipped: ${gate}`, { contactId });
      return;
    }

    const appt = await this.findAppointment(contactId);
    if (!appt) {
      this.store.update(contactId, { status: "ignored", appointment_id: null, calendar_id: null }, now);
      this.log("skipped: no appointment on the setter calendars", { contactId });
      return;
    }
    this.store.update(contactId, { appointment_id: appt.id, calendar_id: appt.calendarId }, now);
    await this.stopReminders(contactId, appt);

    if (convo.ai_replies >= this.cfg.MAX_AI_REPLIES) {
      await this.handOff(contact, `Reached ${this.cfg.MAX_AI_REPLIES} AI replies without locking in a time.`);
      return;
    }

    const history = await this.history(contactId);
    const last = history[history.length - 1];
    if (!kickoff && (!last || last.direction !== "inbound")) {
      this.log("skipped: the newest message isn't from the lead", { contactId });
      return;
    }

    const tz = leadZone(this.cfg, contact.timezone);
    const ctx: AgentContext = {
      kickoff,
      firstName: contact.firstName ?? null,
      timezone: tz,
      appointmentStart: appt.startTime ? toIso(appt.startTime, tz) : null,
      appointmentStatus: appt.appointmentStatus ?? null,
      history,
    };

    const result = await this.agent.run(ctx, this.actionsFor(contact, appt, tz), now);
    this.log("agent result", { contactId, outcome: result.outcome, willSend: !!result.text });

    if (result.text) {
      await this.ghl.sendSms(contactId, result.text);
      this.store.addMessage({ contact_id: contactId, direction: "outbound", body: result.text, created_at: this.clock() });
      const cur = this.store.get(contactId)!;
      this.store.update(contactId, { ai_replies: cur.ai_replies + 1 });
    }
  }

  private pipelineCache: { at: number; pipelines: Awaited<ReturnType<GhlApi["getPipelines"]>> } | null = null;

  /** Ids of the pipeline stages whose names are in `names` (pipelines cached 10 minutes). */
  private async stageIds(names: string[]): Promise<Set<string>> {
    const now = this.clock();
    if (!this.pipelineCache || now - this.pipelineCache.at > 600_000) {
      this.pipelineCache = { at: now, pipelines: await this.ghl.getPipelines() };
    }
    // "Follow Ups", "follow-ups" and "Followups" all match.
    const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, "");
    const wanted = names.map(norm);
    const ids = new Set<string>();
    for (const p of this.pipelineCache.pipelines) {
      for (const st of p.stages) if (wanted.includes(norm(st.name))) ids.add(st.id);
    }
    return ids;
  }

  /** Returns a reason to stay silent, or null if the contact may be answered. Fails closed on API errors. */
  async pipelineGate(contactId: string): Promise<string | null> {
    const needStage = this.cfg.RESCHEDULE_STAGE_NAMES.length > 0;
    const checkClosed = this.cfg.CLOSED_STAGE_NAMES.length > 0;
    if (!needStage && !checkClosed && !this.cfg.SKIP_WON_CLIENTS) return null;
    try {
      const opps = await this.ghl.getOpportunities(contactId);
      if (this.cfg.SKIP_WON_CLIENTS && opps.some((o) => (o.status ?? "").toLowerCase() === "won")) {
        return "contact is a closed (won) client";
      }
      if (checkClosed) {
        const closed = await this.stageIds(this.cfg.CLOSED_STAGE_NAMES);
        if (opps.some((o) => o.pipelineStageId && closed.has(o.pipelineStageId))) return "contact is in a closed pipeline stage";
      }
      if (needStage) {
        const ids = await this.stageIds(this.cfg.RESCHEDULE_STAGE_NAMES);
        if (ids.size === 0) this.log("warning: no pipeline stage matches RESCHEDULE_STAGE_NAMES", { names: this.cfg.RESCHEDULE_STAGE_NAMES });
        const inStage = opps.some((o) => (o.status ?? "open").toLowerCase() === "open" && o.pipelineStageId && ids.has(o.pipelineStageId));
        if (!inStage) return "contact is not in a reschedule pipeline stage";
      }
      return null;
    } catch (e) {
      return `could not read the pipeline (${String(e)}); staying silent to be safe`;
    }
  }

  /** Pull the lead out of the reminder workflows once per appointment time, so they stop getting reminders for the old slot. */
  private async stopReminders(contactId: string, appt: Appointment): Promise<void> {
    if (this.cfg.REMINDER_WORKFLOW_IDS.length === 0) return;
    if (!this.store.markSeen(`unenroll:${contactId}:${appt.id}:${appt.startTime}`, this.clock())) return;
    const start = appt.startTime ? toIso(appt.startTime, this.cfg.BUSINESS_TIMEZONE) : undefined;
    for (const wf of this.cfg.REMINDER_WORKFLOW_IDS) {
      await this.safe(() => this.ghl.removeFromWorkflow(contactId, wf, start));
    }
    this.log("removed from reminder workflows", { contactId, workflows: this.cfg.REMINDER_WORKFLOW_IDS });
  }

  /** The appointment to move: soonest upcoming one that isn't cancelled, else the most recent within the lookback. */
  async findAppointment(contactId: string): Promise<Appointment | null> {
    const now = this.clock();
    const since = now - this.cfg.APPOINTMENT_LOOKBACK_DAYS * 86_400_000;
    const all = (await this.ghl.getContactAppointments(contactId))
      .filter((a) => this.cfg.GHL_CALENDAR_IDS.includes(a.calendarId) && !a.deleted && a.startTime)
      .map((a) => ({ a, ms: toMs(a.startTime, this.cfg.BUSINESS_TIMEZONE) }))
      .filter((x) => x.ms >= since);
    const upcoming = all
      .filter((x) => x.ms >= now && !/cancel/i.test(x.a.appointmentStatus ?? ""))
      .sort((x, y) => x.ms - y.ms);
    if (upcoming.length) return upcoming[0].a;
    const past = all.sort((x, y) => y.ms - x.ms);
    return past[0]?.a ?? null;
  }

  private async history(contactId: string): Promise<TranscriptLine[]> {
    try {
      let conversationId = this.conversationIds.get(contactId);
      if (!conversationId) {
        conversationId = (await this.ghl.findConversationId(contactId)) ?? undefined;
        if (conversationId) this.conversationIds.set(contactId, conversationId);
      }
      if (conversationId) {
        const msgs = await this.ghl.getConversationMessages(conversationId, 20);
        const lines = msgs
          .filter((m) => m.body && m.body.trim())
          .map((m) => ({ direction: m.direction, body: m.body!.trim(), at: m.dateAdded }));
        if (lines.length) {
          // GHL can lag a few seconds; make sure the newest inbound text we received is included.
          const lastLocal = this.store.messages(contactId, 1).find((m) => m.direction === "inbound");
          const lastGhlMs = Date.parse(lines[lines.length - 1].at);
          if (lastLocal && (Number.isNaN(lastGhlMs) || lastLocal.created_at > lastGhlMs + 1000) && lines[lines.length - 1].body !== lastLocal.body) {
            lines.push({ direction: "inbound", body: lastLocal.body, at: new Date(lastLocal.created_at).toISOString() });
          }
          return lines;
        }
      }
    } catch (e) {
      this.log("history fetch failed, using local log", { contactId, error: String(e) });
    }
    return this.store
      .messages(contactId, 20)
      .map((m) => ({ direction: m.direction, body: m.body, at: new Date(m.created_at).toISOString() }));
  }

  private actionsFor(contact: Contact, appt: Appointment, tz: string): AgentActions {
    return {
      findOpenTimes: async (args) => {
        const slots = await this.findOpenTimes(appt.calendarId, tz, args);
        if (slots[0]) this.store.update(contact.id, { pitched_start: slots[0].start });
        return slots;
      },
      bookTime: (start) => this.bookTime(contact, appt, tz, start),
      handOff: (reason) => this.handOff(contact, reason),
      markNotInterested: async (note) => {
        this.store.update(contact.id, { status: "not_interested" });
        await this.safe(() => this.ghl.addNote(contact.id, `AI setter: lead said they're not interested in rescheduling. "${note}"`));
      },
      markNotReschedule: async (note) => {
        this.store.update(contact.id, { status: "ignored" });
        this.log("not a reschedule text, left for the team", { contactId: contact.id, note });
      },
    };
  }

  async findOpenTimes(calendarId: string, tz: string, args: FindArgs): Promise<OpenTime[]> {
    const now = this.clock();
    let from = now + this.cfg.MIN_NOTICE_HOURS * 3_600_000;
    let to = now + this.cfg.SLOT_LOOKAHEAD_DAYS * 86_400_000;
    if (args.not_before) {
      const nb = DateTime.fromISO(args.not_before, { zone: tz });
      if (nb.isValid) from = Math.max(from, nb.toMillis());
    }
    if (args.day) {
      const d = DateTime.fromISO(args.day, { zone: tz });
      if (d.isValid) {
        from = Math.max(from, d.startOf("day").toMillis());
        to = d.endOf("day").toMillis() + 1;
      }
    }
    if (from >= to) return [];
    // GHL limits a free-slots query to 31 days.
    to = Math.min(to, from + 31 * 86_400_000);

    const slots = await this.ghl.getFreeSlots(calendarId, from, to, tz);
    const exclude = new Set((args.exclude ?? []).map((s) => toMs(s, tz)));
    const out: OpenTime[] = [];
    for (const day of Object.keys(slots).sort()) {
      for (const start of slots[day]) {
        const ms = toMs(start, tz);
        if (Number.isNaN(ms) || ms < from || ms >= to || exclude.has(ms)) continue;
        if (args.part_of_day && args.part_of_day !== "any" && partOfDay(start, tz) !== args.part_of_day) continue;
        if (args.day && localDate(start, tz) !== args.day) continue;
        out.push({ start, label: humanTime(start, tz) });
      }
    }
    out.sort((a, b) => toMs(a.start, tz) - toMs(b.start, tz));
    return out.slice(0, 3);
  }

  async bookTime(
    contact: Contact,
    appt: Appointment,
    tz: string,
    start: string,
  ): Promise<{ ok: true; label: string } | { ok: false; error: string }> {
    const ms = toMs(start, tz);
    if (Number.isNaN(ms)) return { ok: false, error: "That start time isn't a valid timestamp." };
    if (ms < this.clock() + this.cfg.MIN_NOTICE_HOURS * 3_600_000) return { ok: false, error: "That time is too soon." };

    // Re-check against a fresh read of the calendar right before booking.
    const day = DateTime.fromMillis(ms, { zone: tz });
    const fresh = await this.ghl.getFreeSlots(appt.calendarId, day.startOf("day").toMillis(), day.endOf("day").toMillis() + 1, tz);
    const match = Object.values(fresh)
      .flat()
      .find((s) => toMs(s, tz) === ms);
    if (!match) return { ok: false, error: "That time is no longer open on the calendar." };

    try {
      await this.ghl.moveAppointment(appt.id, match);
    } catch (e) {
      this.log("move appointment failed", { contactId: contact.id, error: String(e) });
      return { ok: false, error: "The calendar refused that time." };
    }

    // Verify the move actually stuck before telling the lead they're booked.
    if (!this.cfg.DRY_RUN) try {
      const after = await this.ghl.getAppointment(appt.id);
      if (toMs(after.startTime, tz) !== ms) {
        await this.handOff(contact, `Tried to move the appointment to ${humanTime(match, tz)} but GHL still shows ${after.startTime}.`);
        return { ok: false, error: "The calendar didn't save the change. The team has been alerted; tell the lead someone will confirm shortly." };
      }
    } catch (e) {
      this.log("could not verify moved appointment", { contactId: contact.id, error: String(e) });
    }

    const label = humanTime(match, tz);
    this.store.update(contact.id, { status: "booked", booked_start: match, pitched_start: null });
    await this.safe(() => this.ghl.addTags(contact.id, [BOOKED_TAG]));
    await this.safe(() => this.ghl.addNote(contact.id, `AI setter moved the appointment to ${label}.`));
    this.log("booked", { contactId: contact.id, start: match });
    return { ok: true, label };
  }

  async handOff(contact: Contact, reason: string): Promise<void> {
    this.store.update(contact.id, { status: "handoff", handoff_reason: reason, reply_due_at: null });
    await this.safe(() => this.ghl.addTags(contact.id, [HANDOFF_TAG]));
    await this.safe(() => this.ghl.addNote(contact.id, `AI setter handed off: ${reason}\nRemove the "${HANDOFF_TAG}" tag to let the AI reply again.`));
    const name = [contact.firstName, contact.lastName].filter(Boolean).join(" ") || contact.id;
    if (this.cfg.ALERT_WEBHOOK_URL) {
      await this.safe(async () => {
        await fetch(this.cfg.ALERT_WEBHOOK_URL!, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: `AI setter needs you: ${name} (${contact.phone ?? "no phone"}). ${reason}`, contactId: contact.id, reason }),
          signal: AbortSignal.timeout(10_000),
        });
      });
    }
    this.log("handoff", { contactId: contact.id, reason });
  }

  private async safe(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.log("non-critical call failed", { error: String(e) });
    }
  }
}

/** GHL returns ISO with offset in most places but "2021-07-16 11:00:00" (location time) in some. */
export function toMs(t: string, fallbackZone: string): number {
  const iso = DateTime.fromISO(t, { setZone: true });
  if (iso.isValid) return iso.toMillis();
  const sql = DateTime.fromSQL(t, { zone: fallbackZone });
  return sql.isValid ? sql.toMillis() : NaN;
}

function toIso(t: string, zone: string): string {
  const ms = toMs(t, zone);
  return Number.isNaN(ms) ? t : DateTime.fromMillis(ms, { zone }).toISO()!;
}
