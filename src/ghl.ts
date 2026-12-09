import type { Config } from "./config.js";

export interface Contact {
  id: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  timezone?: string;
  tags: string[];
  dnd?: boolean;
  dateAdded?: string; // when the lead was created in GHL
}

export interface Appointment {
  id: string;
  calendarId: string;
  contactId?: string;
  title?: string;
  appointmentStatus?: string;
  startTime: string;
  endTime?: string;
  deleted?: boolean;
}

export interface ThreadMessage {
  id: string;
  direction: "inbound" | "outbound";
  body?: string;
  dateAdded: string;
  messageType?: string;
}

export interface Opportunity {
  id: string;
  pipelineId?: string;
  pipelineStageId?: string;
  contactId?: string;
  contact?: { id?: string };
  status?: string; // open | won | lost | abandoned
}

export interface Pipeline {
  id: string;
  name: string;
  stages: { id: string; name: string }[];
}

/** Free slots keyed by date (YYYY-MM-DD) -> ISO timestamps. */
export type FreeSlots = Record<string, string[]>;

/** Everything the setter needs from GoHighLevel. Faked in tests. */
export interface GhlApi {
  getContact(contactId: string): Promise<Contact>;
  getContactAppointments(contactId: string): Promise<Appointment[]>;
  getAppointment(eventId: string): Promise<Appointment>;
  getConversationMessages(conversationId: string, limit?: number): Promise<ThreadMessage[]>;
  findConversationId(contactId: string): Promise<string | null>;
  getOpportunities(contactId: string): Promise<Opportunity[]>;
  getPipelines(): Promise<Pipeline[]>;
  getOpportunitiesInStage(stageId: string): Promise<Opportunity[]>;
  getFreeSlots(calendarId: string, startMs: number, endMs: number, timezone: string): Promise<FreeSlots>;
  moveAppointment(eventId: string, startIso: string): Promise<Appointment>;
  sendSms(contactId: string, message: string): Promise<{ messageId?: string }>;
  addTags(contactId: string, tags: string[]): Promise<void>;
  removeTags(contactId: string, tags: string[]): Promise<void>;
  addNote(contactId: string, body: string): Promise<void>;
  removeFromWorkflow(contactId: string, workflowId: string, eventStartTime?: string): Promise<void>;
}

export class GhlError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: string,
  ) {
    super(message);
  }
}

export class GhlClient implements GhlApi {
  constructor(private cfg: Config) {}

  private async req<T>(method: string, path: string, opts: { query?: Record<string, string | number>; body?: unknown } = {}): Promise<T> {
    const url = new URL(path, this.cfg.GHL_API_BASE);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    let lastErr: unknown;
    // Retry transient failures (429 / 5xx / network) with backoff. GHL rate limits bursts.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.cfg.GHL_TOKEN}`,
            Version: this.cfg.GHL_API_VERSION,
            Accept: "application/json",
            ...(opts.body ? { "Content-Type": "application/json" } : {}),
          },
          body: opts.body ? JSON.stringify(opts.body) : undefined,
          signal: AbortSignal.timeout(20_000),
        });
        const text = await res.text();
        if (res.ok) return (text ? JSON.parse(text) : {}) as T;
        const err = new GhlError(`GHL ${method} ${url.pathname} -> ${res.status}`, res.status, text.slice(0, 500));
        if (res.status !== 429 && res.status < 500) throw err;
        lastErr = err;
      } catch (e) {
        if (e instanceof GhlError && e.status !== 429 && e.status < 500) throw e;
        lastErr = e;
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    throw lastErr;
  }

  async getContact(contactId: string): Promise<Contact> {
    const r = await this.req<{ contact: Contact & { tags?: string[] } }>("GET", `/contacts/${contactId}`);
    return { ...r.contact, tags: r.contact.tags ?? [] };
  }

  async getContactAppointments(contactId: string): Promise<Appointment[]> {
    const r = await this.req<{ events: Appointment[] }>("GET", `/contacts/${contactId}/appointments`);
    return r.events ?? [];
  }

  async getAppointment(eventId: string): Promise<Appointment> {
    const r = await this.req<{ appointment?: Appointment; event?: Appointment }>("GET", `/calendars/events/appointments/${eventId}`);
    const a = r.appointment ?? r.event;
    if (!a) throw new Error(`Appointment ${eventId} not found`);
    return a;
  }

  async getConversationMessages(conversationId: string, limit = 30): Promise<ThreadMessage[]> {
    const r = await this.req<{ messages: { messages?: ThreadMessage[] } }>("GET", `/conversations/${conversationId}/messages`, {
      query: { limit, type: "TYPE_SMS" },
    });
    // GHL returns newest first; callers want oldest first.
    return [...(r.messages?.messages ?? [])].reverse();
  }

  async findConversationId(contactId: string): Promise<string | null> {
    const r = await this.req<{ conversations?: { id: string }[] }>("GET", `/conversations/search`, {
      query: { locationId: this.cfg.GHL_LOCATION_ID, contactId, limit: 1 },
    });
    return r.conversations?.[0]?.id ?? null;
  }

  async getOpportunities(contactId: string): Promise<Opportunity[]> {
    const r = await this.req<{ opportunities?: Opportunity[] }>("GET", `/opportunities/search`, {
      // GHL's search takes snake_case filters; send both spellings, then filter here too,
      // because an ignored filter returns every opportunity in the account.
      query: { location_id: this.cfg.GHL_LOCATION_ID, locationId: this.cfg.GHL_LOCATION_ID, contact_id: contactId, status: "all", limit: 100 },
    });
    return (r.opportunities ?? []).filter((o) => (o.contactId ?? o.contact?.id) === contactId);
  }

  async getOpportunitiesInStage(stageId: string): Promise<Opportunity[]> {
    const r = await this.req<{ opportunities?: Opportunity[] }>("GET", `/opportunities/search`, {
      query: {
        location_id: this.cfg.GHL_LOCATION_ID,
        locationId: this.cfg.GHL_LOCATION_ID,
        pipeline_stage_id: stageId,
        status: "open",
        limit: 100,
      },
    });
    return (r.opportunities ?? []).filter((o) => o.pipelineStageId === stageId && (o.status ?? "open").toLowerCase() === "open");
  }

  async getPipelines(): Promise<Pipeline[]> {
    const r = await this.req<{ pipelines?: Pipeline[] }>("GET", `/opportunities/pipelines`, {
      query: { locationId: this.cfg.GHL_LOCATION_ID },
    });
    return (r.pipelines ?? []).map((p) => ({ ...p, stages: p.stages ?? [] }));
  }

  async getFreeSlots(calendarId: string, startMs: number, endMs: number, timezone: string): Promise<FreeSlots> {
    const r = await this.req<Record<string, { slots?: string[] } | unknown>>("GET", `/calendars/${calendarId}/free-slots`, {
      query: { startDate: startMs, endDate: endMs, timezone },
    });
    const out: FreeSlots = {};
    for (const [day, v] of Object.entries(r)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && v && typeof v === "object" && Array.isArray((v as { slots?: unknown }).slots)) {
        out[day] = (v as { slots: string[] }).slots;
      }
    }
    return out;
  }

  async moveAppointment(eventId: string, startIso: string): Promise<Appointment> {
    if (this.cfg.DRY_RUN) {
      console.log(`[DRY_RUN] would move appointment ${eventId} to ${startIso}`);
      return { ...(await this.getAppointment(eventId)), startTime: startIso };
    }
    // Keeps the same length (endTime omitted) and validates against the calendar's free slots
    // (ignoreFreeSlotValidation left false) so GHL itself refuses a double booking.
    const r = await this.req<Appointment & { appointment?: Appointment }>("PUT", `/calendars/events/appointments/${eventId}`, {
      body: { startTime: startIso, appointmentStatus: "confirmed", toNotify: true },
    });
    return r.appointment ?? r;
  }

  async sendSms(contactId: string, message: string): Promise<{ messageId?: string }> {
    if (this.cfg.DRY_RUN) {
      console.log(`[DRY_RUN] SMS to ${contactId}: ${message}`);
      return { messageId: `dry-${Date.now()}` };
    }
    const r = await this.req<{ messageId?: string }>("POST", `/conversations/messages`, {
      body: {
        type: "SMS",
        contactId,
        message,
        status: "pending",
        ...(this.cfg.GHL_FROM_NUMBER ? { fromNumber: this.cfg.GHL_FROM_NUMBER } : {}),
      },
    });
    return { messageId: r.messageId };
  }

  async addTags(contactId: string, tags: string[]): Promise<void> {
    if (this.cfg.DRY_RUN) return void console.log(`[DRY_RUN] would tag ${contactId}: ${tags.join(", ")}`);
    await this.req("POST", `/contacts/${contactId}/tags`, { body: { tags } });
  }

  async removeTags(contactId: string, tags: string[]): Promise<void> {
    await this.req("DELETE", `/contacts/${contactId}/tags`, { body: { tags } });
  }

  async removeFromWorkflow(contactId: string, workflowId: string, eventStartTime?: string): Promise<void> {
    if (this.cfg.DRY_RUN) return void console.log(`[DRY_RUN] would remove ${contactId} from workflow ${workflowId}`);
    await this.req("DELETE", `/contacts/${contactId}/workflow/${workflowId}`, {
      body: eventStartTime ? { eventStartTime } : {},
    });
  }

  async addNote(contactId: string, body: string): Promise<void> {
    if (this.cfg.DRY_RUN) return void console.log(`[DRY_RUN] would add note to ${contactId}: ${body}`);
    await this.req("POST", `/contacts/${contactId}/notes`, { body: { body } });
  }
}
