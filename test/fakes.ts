import type Anthropic from "@anthropic-ai/sdk";
import { loadConfig, type Config } from "../src/config.js";
import type { Appointment, Contact, FreeSlots, GhlApi, Opportunity, Pipeline, ThreadMessage } from "../src/ghl.js";

export function testConfig(over: Record<string, string> = {}): Config {
  return loadConfig({
    GHL_TOKEN: "pit-test",
    GHL_LOCATION_ID: "loc1",
    GHL_CALENDAR_IDS: "calA,calB",
    WEBHOOK_SECRET: "webhook-secret-123456",
    ADMIN_SECRET: "admin-secret-1234567",
    BUSINESS_TIMEZONE: "America/Chicago",
    REPLY_DEBOUNCE_SECONDS: "15",
    REPLY_DELAY_MAX_SECONDS: "15",
    MIN_NOTICE_HOURS: "2",
    ...over,
  });
}

export class FakeGhl implements GhlApi {
  contacts = new Map<string, Contact>();
  appointments: Appointment[] = [];
  slots: Record<string, FreeSlots> = {}; // calendarId -> slots
  opportunities = new Map<string, Opportunity[]>();
  pipelines: Pipeline[] = [
    { id: "p1", name: "Sales", stages: [{ id: "s-new", name: "New Lead" }, { id: "s-resched", name: "Reschedule" }, { id: "s-closed", name: "Closed" }, { id: "s-fu", name: "Follow-Ups" }] },
  ];
  opportunitiesError = false;
  sent: { contactId: string; message: string }[] = [];
  tags: { contactId: string; tags: string[] }[] = [];
  notes: { contactId: string; body: string }[] = [];
  moves: { eventId: string; start: string }[] = [];
  /** Set to make getAppointment report a different time than requested (simulates a silent GHL failure). */
  ignoreMoves = false;

  async getContact(id: string) {
    const c = this.contacts.get(id);
    if (!c) throw new Error("no contact");
    return c;
  }
  async getContactAppointments(id: string) {
    return this.appointments.filter((a) => a.contactId === id);
  }
  async getAppointment(id: string) {
    const a = this.appointments.find((x) => x.id === id);
    if (!a) throw new Error("no appt");
    return a;
  }
  async getConversationMessages(): Promise<ThreadMessage[]> {
    return [];
  }
  async findConversationId() {
    return null;
  }
  async getOpportunities(contactId: string) {
    if (this.opportunitiesError) throw new Error("403 missing scope");
    return this.opportunities.get(contactId) ?? [];
  }
  async getOpportunitiesInStage(stageId: string) {
    const out: Opportunity[] = [];
    for (const [contactId, list] of this.opportunities) {
      for (const o of list) if (o.pipelineStageId === stageId && (o.status ?? "open") === "open") out.push({ ...o, contactId });
    }
    return out;
  }
  async getPipelines() {
    return this.pipelines;
  }
  async getFreeSlots(calendarId: string, startMs: number, endMs: number) {
    const all = this.slots[calendarId] ?? {};
    const out: FreeSlots = {};
    for (const [d, list] of Object.entries(all)) {
      const kept = list.filter((s) => {
        const ms = Date.parse(s);
        return ms >= startMs && ms < endMs;
      });
      if (kept.length) out[d] = kept;
    }
    return out;
  }
  async moveAppointment(eventId: string, start: string) {
    this.moves.push({ eventId, start });
    const a = this.appointments.find((x) => x.id === eventId)!;
    if (!this.ignoreMoves) {
      a.startTime = start;
      a.appointmentStatus = "confirmed";
    }
    return a;
  }
  async sendSms(contactId: string, message: string) {
    this.sent.push({ contactId, message });
    return { messageId: `m${this.sent.length}` };
  }
  async addTags(contactId: string, tags: string[]) {
    this.tags.push({ contactId, tags });
    const c = this.contacts.get(contactId);
    if (c) c.tags = [...new Set([...c.tags, ...tags])];
  }
  async removeTags() {}
  removed: { contactId: string; workflowId: string }[] = [];
  async removeFromWorkflow(contactId: string, workflowId: string) {
    this.removed.push({ contactId, workflowId });
  }
  async addNote(contactId: string, body: string) {
    this.notes.push({ contactId, body });
  }
}

type Step = { tool: string; input: Record<string, unknown> } | { text: string } | { refusal: true };

/**
 * A scripted stand-in for Claude. Each call to create() consumes one turn: a list of tool calls,
 * or a final text. Records every request so tests can assert on what the model was shown.
 */
export class ScriptedClaude {
  requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  private turns: Step[][] = [];

  queue(...turns: (Step | Step[])[]) {
    for (const t of turns) this.turns.push(Array.isArray(t) ? t : [t]);
    return this;
  }

  create = async (p: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage> => {
    this.requests.push(structuredClone(p));
    const turn = this.turns.shift();
    if (!turn) throw new Error("ScriptedClaude ran out of turns");
    if (turn.length === 1 && "refusal" in turn[0]) {
      return { content: [], stop_reason: "refusal" } as unknown as Anthropic.Beta.BetaMessage;
    }
    const content = turn.map((s, i) =>
      "tool" in s ? { type: "tool_use", id: `tu_${this.requests.length}_${i}`, name: s.tool, input: s.input } : { type: "text", text: (s as { text: string }).text },
    );
    const hasTool = turn.some((s) => "tool" in s);
    return { content, stop_reason: hasTool ? "tool_use" : "end_turn" } as unknown as Anthropic.Beta.BetaMessage;
  };

  /** The tool_result contents sent back in the most recent request. */
  lastToolResults(): string[] {
    const last = this.requests.at(-1)!;
    const msg = last.messages.at(-1)!;
    if (!Array.isArray(msg.content)) return [];
    return msg.content.filter((b: any) => b.type === "tool_result").map((b: any) => String(b.content));
  }
}
