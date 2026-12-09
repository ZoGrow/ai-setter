import { beforeEach, describe, expect, it } from "vitest";
import { ClaudeAgent, sanitizeSms } from "../src/agent.js";
import { Store } from "../src/db.js";
import { parseInbound } from "../src/server.js";
import { HANDOFF_TAG, Setter } from "../src/setter.js";
import { FakeGhl, ScriptedClaude, testConfig } from "./fakes.js";

// Wed Dec 9 2026, 9:00 AM CST
const NOW = Date.parse("2026-12-09T15:00:00Z");
const S = {
  wed10: "2026-12-09T10:00:00-06:00", // inside the 2h notice window -> never offered
  wed15: "2026-12-09T15:00:00-06:00",
  thu10: "2026-12-10T10:00:00-06:00",
  thu15: "2026-12-10T15:00:00-06:00",
  fri09: "2026-12-11T09:00:00-06:00",
};

let cfg = testConfig();
let ghl: FakeGhl;
let store: Store;
let claude: ScriptedClaude;
let clock: number;
let setter: Setter;

function setup(over: Record<string, string> = {}) {
  cfg = testConfig(over);
  ghl = new FakeGhl();
  store = new Store(":memory:");
  claude = new ScriptedClaude();
  clock = NOW;
  setter = new Setter(cfg, store, ghl, new ClaudeAgent(cfg, claude.create), () => {}, () => clock);
  ghl.contacts.set("c1", { id: "c1", firstName: "John", phone: "+15550001111", timezone: "America/Chicago", tags: [], dateAdded: "2026-12-02T10:00:00Z" });
  ghl.appointments.push({
    id: "appt1",
    calendarId: "calA",
    contactId: "c1",
    appointmentStatus: "noshow",
    startTime: "2026-12-08T14:00:00-06:00",
  });
  ghl.slots.calA = {
    "2026-12-09": [S.wed10, S.wed15],
    "2026-12-10": [S.thu10, S.thu15],
    "2026-12-11": [S.fri09],
  };
}

async function textIn(body: string, id?: string) {
  const r = await setter.handleInbound({ contactId: "c1", body, messageId: id });
  clock += 16_000; // past the debounce
  await setter.processDue();
  return r;
}

beforeEach(() => setup());

describe("parseInbound", () => {
  it("reads the GHL workflow custom webhook body", () => {
    expect(parseInbound({ contact_id: "c1", message: "can we move it?" })).toMatchObject({ contactId: "c1", body: "can we move it?" });
  });
  it("reads the InboundMessage webhook payload", () => {
    expect(
      parseInbound({ type: "InboundMessage", contactId: "c1", body: "hi", messageId: "m1", conversationId: "cv1", direction: "inbound", messageType: "SMS" }),
    ).toMatchObject({ contactId: "c1", body: "hi", messageId: "m1", conversationId: "cv1" });
  });
  it("ignores outbound and empty payloads", () => {
    expect(parseInbound({ contactId: "c1", body: "x", direction: "outbound" })).toBeNull();
    expect(parseInbound({ contact_id: "c1", message: "  " })).toBeNull();
  });
});

describe("sanitizeSms", () => {
  it("drops NO_REPLY and strips markdown/quotes", () => {
    expect(sanitizeSms("NO_REPLY")).toBeNull();
    expect(sanitizeSms('"**Hey** John"')).toBe("Hey John");
  });
  it("caps very long texts", () => {
    expect(sanitizeSms("Hello there. ".repeat(100))!.length).toBeLessThanOrEqual(480);
  });
});

describe("open times", () => {
  it("returns the soonest times after the minimum notice, soonest first, max 3", async () => {
    const r = await setter.findOpenTimes("calA", "America/Chicago", {});
    expect(r.map((x) => x.start)).toEqual([S.wed15, S.thu10, S.thu15]);
    expect(r[0].label).toBe("Wed Dec 9, 3:00 PM CST");
  });
  it("honors exclude, day and part of day", async () => {
    expect((await setter.findOpenTimes("calA", "America/Chicago", { exclude: [S.wed15] }))[0].start).toBe(S.thu10);
    expect((await setter.findOpenTimes("calA", "America/Chicago", { day: "2026-12-10", part_of_day: "afternoon" })).map((x) => x.start)).toEqual([
      S.thu15,
    ]);
    expect(await setter.findOpenTimes("calA", "America/Chicago", { day: "2026-12-12" })).toEqual([]);
  });
});

describe("appointment lookup", () => {
  it("prefers an upcoming appointment, ignores other calendars and cancelled upcoming ones", async () => {
    ghl.appointments.push(
      { id: "other", calendarId: "calZ", contactId: "c1", startTime: "2026-12-12T10:00:00-06:00" },
      { id: "cxl", calendarId: "calB", contactId: "c1", appointmentStatus: "cancelled", startTime: "2026-12-11T10:00:00-06:00" },
      { id: "up", calendarId: "calB", contactId: "c1", appointmentStatus: "confirmed", startTime: "2026-12-14T10:00:00-06:00" },
    );
    expect((await setter.findAppointment("c1"))!.id).toBe("up");
  });
  it("falls back to the most recent missed appointment", async () => {
    expect((await setter.findAppointment("c1"))!.id).toBe("appt1");
  });
});

describe("conversation flow", () => {
  it("pitches the closest time, then moves the appointment when the lead says yes", async () => {
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey John, no worries, we can do today at 3 PM CST, does that work?" });
    await textIn("hey sorry I missed it, can we reschedule?", "m1");

    expect(ghl.sent).toEqual([{ contactId: "c1", message: "Hey John, no worries, we can do today at 3 PM CST, does that work?" }]);
    expect(claude.lastToolResults()[0]).toContain(S.wed15);
    expect(store.get("c1")).toMatchObject({ status: "active", pitched_start: S.wed15, ai_replies: 1, appointment_id: "appt1" });

    claude.queue({ tool: "book_time", input: { start: S.wed15 } }, { text: "Perfect, you're all set for today at 3 PM CST. Talk then!" });
    await textIn("yes that works", "m2");

    expect(ghl.moves).toEqual([{ eventId: "appt1", start: S.wed15 }]);
    expect(ghl.appointments[0].startTime).toBe(S.wed15);
    expect(store.get("c1")).toMatchObject({ status: "booked", booked_start: S.wed15 });
    expect(ghl.sent.at(-1)!.message).toContain("all set");
    // The model was shown the earlier exchange.
    const prompt = JSON.stringify(claude.requests.at(-2)!.messages[0]);
    expect(prompt).toContain("yes that works");
    expect(prompt).toContain("does that work?");
  });

  it("refuses to book a time that is not open and tells the model why", async () => {
    claude.queue({ tool: "book_time", input: { start: "2026-12-10T12:00:00-06:00" } }, { text: "Sorry, that one just got taken. How about Thu at 10 AM CST?" });
    await textIn("can we do thursday at noon?");
    expect(ghl.moves).toEqual([]);
    expect(claude.lastToolResults()[0]).toContain("no longer open");
    expect(store.get("c1")!.status).toBe("active");
  });

  it("hands off when GHL doesn't actually save the new time", async () => {
    ghl.ignoreMoves = true;
    claude.queue({ tool: "book_time", input: { start: S.thu10 } }, { text: "Someone from the team will confirm shortly." });
    await textIn("thursday 10am works");
    expect(store.get("c1")!.status).toBe("handoff");
    expect(ghl.contacts.get("c1")!.tags).toContain(HANDOFF_TAG);
  });

  it("debounces several quick texts into one reply and ignores webhook retries", async () => {
    claude.queue({ tool: "find_open_time", input: {} }, { text: "No worries John, we can do today at 3 PM CST, does that work?" });
    await setter.handleInbound({ contactId: "c1", body: "hey", messageId: "a" });
    expect(await setter.handleInbound({ contactId: "c1", body: "hey", messageId: "a" })).toBe("duplicate");
    clock += 5_000;
    await setter.handleInbound({ contactId: "c1", body: "need to move my call", messageId: "b" });
    clock += 10_000;
    await setter.processDue(); // 10s after the 2nd text: still waiting
    expect(ghl.sent).toHaveLength(0);
    clock += 6_000;
    await setter.processDue();
    await setter.processDue();
    expect(ghl.sent).toHaveLength(1);
  });

  it("stays silent for contacts with no appointment on the setter calendars", async () => {
    ghl.appointments = [];
    await textIn("who is this?");
    expect(claude.requests).toHaveLength(0);
    expect(ghl.sent).toHaveLength(0);
    expect(store.get("c1")!.status).toBe("ignored");
  });

  it("stays silent when the contact is tagged ai-pause", async () => {
    ghl.contacts.get("c1")!.tags = ["AI-Pause"];
    await textIn("can we reschedule");
    expect(claude.requests).toHaveLength(0);
    expect(ghl.sent).toHaveLength(0);
  });

  it("never texts when the model says the message isn't about rescheduling", async () => {
    claude.queue({ tool: "not_a_reschedule", input: { note: "asked about invoice" } }, { text: "Let me check on that!" });
    await textIn("did you get my invoice?");
    expect(ghl.sent).toHaveLength(0);
    expect(store.get("c1")!.status).toBe("ignored");
  });

  it("hands off pricing questions and stays quiet afterwards until the tag is removed", async () => {
    claude.queue({ tool: "hand_off_to_human", input: { reason: "Asked about pricing" } }, { text: "Good question, someone from the team will reach out shortly." });
    await textIn("how much does this cost?");
    expect(store.get("c1")).toMatchObject({ status: "handoff", handoff_reason: "Asked about pricing" });
    expect(ghl.notes.at(-1)!.body).toContain("Asked about pricing");
    expect(ghl.sent).toHaveLength(1);

    await textIn("hello?");
    expect(ghl.sent).toHaveLength(1); // still tagged ai-handoff -> no reply

    ghl.contacts.get("c1")!.tags = []; // team removes the tag
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey John, we can do today at 3 PM CST, does that work?" });
    await textIn("ok can we reschedule now");
    expect(ghl.sent).toHaveLength(2);
  });

  it("hands off when the model refuses", async () => {
    claude.queue({ refusal: true });
    await textIn("...");
    expect(store.get("c1")!.status).toBe("handoff");
    expect(ghl.sent).toHaveLength(0);
  });

  it("hands off after too many AI replies without a booking", async () => {
    setup({ MAX_AI_REPLIES: "1" });
    claude.queue({ tool: "find_open_time", input: {} }, { text: "We can do today at 3 PM CST, does that work?" });
    await textIn("reschedule pls");
    await textIn("hmm not sure");
    expect(store.get("c1")!.status).toBe("handoff");
    expect(ghl.sent).toHaveLength(1);
  });

  it("sends the configured model, adaptive thinking and refusal fallbacks", async () => {
    claude.queue({ text: "NO_REPLY" });
    await textIn("thanks!");
    const req = claude.requests[0];
    expect(req.model).toBe("claude-opus-5-5");
    expect(req.thinking).toEqual({ type: "adaptive" });
    expect(req.fallbacks).toBe("default");
    expect(ghl.sent).toHaveLength(0);
  });
});

describe("lenientJson", async () => {
  const { lenientJson } = await import("../src/server.js");
  it("parses normal JSON", () => {
    expect(lenientJson('{"contact_id":"c1","message":"hi"}')).toEqual({ contact_id: "c1", message: "hi" });
  });
  it("recovers a GHL body broken by quotes and line breaks in the text", () => {
    const raw = '{\n  "contact_id": "c1",\n  "message": "can we do "thursday"\nat 3?"\n}';
    expect(lenientJson(raw)).toEqual({ contact_id: "c1", message: 'can we do "thursday"\nat 3?' });
  });
});

describe("pipeline stage gate", () => {
  beforeEach(() => setup({ RESCHEDULE_STAGE_NAMES: "reschedule" }));

  it("replies to leads in the reschedule stage", async () => {
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-resched", status: "open" }]);
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey John, we can do today at 3 PM CST, does that work?" });
    await textIn("can we reschedule?");
    expect(ghl.sent).toHaveLength(1);
  });

  it("stays silent for leads in other stages", async () => {
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-new", status: "open" }]);
    await textIn("can we reschedule?");
    expect(claude.requests).toHaveLength(0);
    expect(ghl.sent).toHaveLength(0);
    expect(store.get("c1")!.status).toBe("ignored");
  });

  it("stays silent for closed (won) clients even if also in the reschedule stage", async () => {
    ghl.opportunities.set("c1", [
      { id: "o1", pipelineStageId: "s-resched", status: "open" },
      { id: "o2", pipelineStageId: "s-closed", status: "won" },
    ]);
    await textIn("can we reschedule?");
    expect(ghl.sent).toHaveLength(0);
  });

  it("stays silent when opportunities can't be read (e.g. missing scope)", async () => {
    ghl.opportunitiesError = true;
    await textIn("can we reschedule?");
    expect(ghl.sent).toHaveLength(0);
  });
});

describe("closed stage", () => {
  it("stays silent for contacts in the Closed stage even when the opportunity isn't marked won", async () => {
    setup({ RESCHEDULE_STAGE_NAMES: "Reschedule" });
    ghl.opportunities.set("c1", [
      { id: "o1", pipelineStageId: "s-resched", status: "open" },
      { id: "o2", pipelineStageId: "s-closed", status: "open" },
    ]);
    await textIn("can we reschedule?");
    expect(ghl.sent).toHaveLength(0);
    expect(store.get("c1")!.status).toBe("ignored");
  });
});

describe("reminder workflows", () => {
  it("removes the lead from reminder workflows once, when the AI takes over", async () => {
    setup({ REMINDER_WORKFLOW_IDS: "wf-remind" });
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey John, we can do today at 3 PM CST, does that work?" });
    await textIn("can we reschedule?");
    claude.queue({ text: "No worries, take your time." });
    await textIn("let me check my calendar");
    expect(ghl.removed).toEqual([{ contactId: "c1", workflowId: "wf-remind" }]);
  });
  it("leaves workflows alone for contacts the AI ignores", async () => {
    setup({ REMINDER_WORKFLOW_IDS: "wf-remind" });
    ghl.appointments = [];
    await textIn("hi");
    expect(ghl.removed).toEqual([]);
  });
});

describe("moved into the reschedule stage", () => {
  beforeEach(() => setup({ RESCHEDULE_STAGE_NAMES: "Reschedule" }));

  it("answers the lead's earlier unanswered text as soon as they're moved into the stage", async () => {
    // Lead texts while still in another stage: AI stays quiet.
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-new", status: "open" }]);
    await textIn("hey can we reschedule?");
    expect(ghl.sent).toHaveLength(0);

    // Team moves them to Reschedule; GHL fires the stage webhook.
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-resched", status: "open" }]);
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey John, no worries, we can do today at 3 PM CST, does that work?" });
    await setter.handleStageChange("c1");
    clock += 3000;
    await setter.processDue();
    expect(ghl.sent).toHaveLength(1);
    expect(JSON.stringify(claude.requests[0].messages[0])).toContain("hey can we reschedule?");
  });

  it("texts first with the soonest time when a lead is moved in without having texted", async () => {
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-resched", status: "open" }]);
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey John, wanted to get our call back on the books, we can do today at 3 PM CST, does that work?" });
    await setter.handleStageChange("c1");
    clock += 3000;
    await setter.processDue();
    expect(ghl.sent).toHaveLength(1);
    expect(JSON.stringify(claude.requests[0].messages[0])).toContain("just marked this lead");
  });

  it("the stage poller hands newly moved leads to the AI, but never blasts leads already in the stage at startup", async () => {
    ghl.contacts.set("c2", { id: "c2", firstName: "Amy", timezone: "America/Chicago", tags: [], dateAdded: "2026-12-01T08:00:00Z" });
    ghl.appointments.push({ id: "appt2", calendarId: "calA", contactId: "c2", appointmentStatus: "noshow", startTime: "2026-12-08T11:00:00-06:00" });
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-resched", status: "open" }]);

    await setter.pollRescheduleStage(); // first run: c1 was already there -> no text
    clock += 3000;
    await setter.processDue();
    expect(ghl.sent).toHaveLength(0);

    ghl.opportunities.set("c2", [{ id: "o2", pipelineStageId: "s-resched", status: "open" }]); // team moves Amy
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey Amy, we can do today at 3 PM CST, does that work?" });
    await setter.pollRescheduleStage();
    await setter.pollRescheduleStage(); // second poll doesn't re-trigger
    clock += 3000;
    await setter.processDue();
    expect(ghl.sent).toEqual([{ contactId: "c2", message: "Hey Amy, we can do today at 3 PM CST, does that work?" }]);
  });

});

describe("default mode (no stage needed)", () => {
  it("handles a reschedule text without anyone touching the pipeline", async () => {
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-new", status: "open" }]);
    claude.queue({ tool: "find_open_time", input: {} }, { text: "Hey John, no worries, we can do today at 3 PM CST, does that work?" });
    await textIn("need to reschedule our call");
    expect(ghl.sent).toHaveLength(1);
  });
  it("never replies to leads in a follow-ups stage, whatever it's spelled like", async () => {
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-fu", status: "open" }]);
    await textIn("need to reschedule our call");
    expect(claude.requests).toHaveLength(0);
    expect(ghl.sent).toHaveLength(0);
  });
});

describe("kickoff a stage", () => {
  it("follows up with everyone in the stage who passes the checks, one at a time", async () => {
    ghl.contacts.set("c2", { id: "c2", firstName: "Amy", timezone: "America/Chicago", tags: [], dateAdded: "2026-12-01T08:00:00Z" });
    ghl.appointments.push({ id: "appt2", calendarId: "calA", contactId: "c2", appointmentStatus: "noshow", startTime: "2026-12-08T11:00:00-06:00" });
    ghl.contacts.set("c3", { id: "c3", firstName: "Closed Carl", timezone: "America/Chicago", tags: [], dateAdded: "2026-12-01T08:00:00Z" });
    ghl.appointments.push({ id: "appt3", calendarId: "calA", contactId: "c3", appointmentStatus: "noshow", startTime: "2026-12-08T12:00:00-06:00" });
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-resched", status: "open" }]);
    ghl.opportunities.set("c2", [{ id: "o2", pipelineStageId: "s-resched", status: "open" }]);
    ghl.opportunities.set("c3", [
      { id: "o3", pipelineStageId: "s-resched", status: "open" },
      { id: "o4", pipelineStageId: "s-closed", status: "won" },
    ]);

    const queued = await setter.kickoffStage(["reschedule"]);
    expect(queued.sort()).toEqual(["c1", "c2", "c3"]);

    claude.queue(
      { tool: "find_open_time", input: {} },
      { text: "Hey John, we can do today at 3 PM CST, does that work?" },
      { tool: "find_open_time", input: {} },
      { text: "Hey Amy, we can do today at 3 PM CST, does that work?" },
    );
    clock += 3000;
    await setter.processDue();
    expect(ghl.sent).toHaveLength(1); // spaced out, not all at once
    clock += 20 * 60_000;
    await setter.processDue();
    expect(ghl.sent.map((m) => m.contactId).sort()).toEqual(["c1", "c2"]); // closed client skipped
  });
});

describe("kickoff safety", () => {
  it("refuses to queue a huge list and queues nothing", async () => {
    for (let i = 0; i < 20; i++) {
      ghl.contacts.set(`x${i}`, { id: `x${i}`, tags: [], dateAdded: "2026-12-03T10:00:00Z" });
      ghl.opportunities.set(`x${i}`, [{ id: `ox${i}`, pipelineStageId: "s-resched", status: "open" }]);
    }
    await expect(setter.kickoffStage(["reschedule"])).rejects.toThrow(/refusing/);
    expect(store.dueReplies(clock + 3_600_000)).toHaveLength(0);
  });

  it("can cancel queued kickoff follow-ups before they go out", async () => {
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-resched", status: "open" }]);
    await setter.kickoffStage(["reschedule"]);
    expect(setter.cancelKickoffs()).toBe(1);
    clock += 3_600_000;
    await setter.processDue();
    expect(ghl.sent).toHaveLength(0);
  });
});

describe("GHL opportunity search filters", () => {
  it("keeps only the asked-for stage and contact even if GHL ignores the filter", async () => {
    const { GhlClient } = await import("../src/ghl.js");
    const everything = {
      opportunities: [
        { id: "a", pipelineStageId: "s-resched", status: "open", contactId: "c1" },
        { id: "b", pipelineStageId: "s-other", status: "open", contactId: "c2" },
        { id: "c", pipelineStageId: "s-closed", status: "won", contactId: "c3" },
      ],
    };
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (u: string) => {
      urls.push(String(u));
      return new Response(JSON.stringify(everything), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = new GhlClient(testConfig());
      expect((await client.getOpportunitiesInStage("s-resched")).map((o) => o.id)).toEqual(["a"]);
      expect((await client.getOpportunities("c3")).map((o) => o.id)).toEqual(["c"]);
      expect(urls[0]).toContain("pipeline_stage_id=s-resched");
      expect(urls[1]).toContain("contact_id=c3");
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("this month's leads only", () => {
  it("ignores a lead created last month, even if they ask to reschedule", async () => {
    ghl.contacts.set("c1", { id: "c1", firstName: "John", timezone: "America/Chicago", tags: [], dateAdded: "2026-11-28T10:00:00Z" });
    await textIn("can we reschedule?");
    expect(claude.requests).toHaveLength(0);
    expect(ghl.sent).toHaveLength(0);
  });

  it("ignores a lead with no created date", async () => {
    ghl.contacts.set("c1", { id: "c1", firstName: "John", timezone: "America/Chicago", tags: [] });
    await textIn("can we reschedule?");
    expect(ghl.sent).toHaveLength(0);
  });

  it("leaves older leads out of a stage follow-up", async () => {
    ghl.contacts.set("old", { id: "old", tags: [], dateAdded: "2026-10-01T10:00:00Z" });
    ghl.opportunities.set("old", [{ id: "oo", pipelineStageId: "s-resched", status: "open" }]);
    ghl.opportunities.set("c1", [{ id: "o1", pipelineStageId: "s-resched", status: "open" }]);
    expect((await setter.previewStage(["reschedule"])).map((l) => l.id)).toEqual(["c1"]);
  });
});
