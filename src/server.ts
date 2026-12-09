import express, { type Request, type Response, type NextFunction } from "express";
import crypto from "node:crypto";
import type { Config } from "./config.js";
import type { Store } from "./db.js";
import type { InboundEvent, Setter } from "./setter.js";

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function requireSecret(secret: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const given = (req.header("x-setter-key") ?? (typeof req.query.key === "string" ? req.query.key : "")).trim();
    if (!given || !safeEqual(given, secret)) return res.status(401).json({ error: "unauthorized" });
    next();
  };
}

const pick = (...vals: unknown[]): string | undefined => {
  for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
  return undefined;
};

/**
 * Accepts either:
 *  - a GHL workflow "Custom Webhook" action with body keys contact_id={{contact.id}}, message={{message.body}}
 *  - the GHL InboundMessage webhook payload (contactId, body, messageId, conversationId, messageType)
 */
export function parseInbound(b: Record<string, any>): InboundEvent | null {
  if (b?.direction && b.direction !== "inbound") return null;
  const contactId = pick(b?.contact_id, b?.contactId, b?.contact?.id, b?.customData?.contact_id);
  const body = pick(
    typeof b?.message === "string" ? b.message : undefined,
    b?.message?.body,
    b?.body,
    b?.message_body,
    b?.customData?.message,
  );
  if (!contactId || !body) return null;
  return {
    contactId,
    body,
    messageId: pick(b?.messageId, b?.message_id, b?.message?.id),
    conversationId: pick(b?.conversationId, b?.conversation_id),
    dateAdded: pick(b?.dateAdded, b?.date_added),
    messageType: pick(b?.messageType, typeof b?.message?.type === "string" ? b.message.type : undefined),
  };
}

/** JSON.parse, or for broken GHL bodies, pull out the contact id and treat the rest of the message field as text. */
export function lenientJson(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : {};
  } catch {
    const contact = raw.match(/"contact_?[iI]d"\s*:\s*"([^"]+)"/);
    const msg = raw.match(/"message"\s*:\s*"([\s\S]*)"\s*\}?\s*$/);
    if (!contact) return {};
    return { contact_id: contact[1], message: msg ? msg[1].replace(/"\s*,?\s*$/, "") : undefined };
  }
}

export function buildServer(cfg: Config, store: Store, setter: Setter) {
  const app = express();
  // GHL pastes {{message.body}} into the JSON raw, so a text containing quotes or line breaks
  // produces invalid JSON. Read the body as text and fall back to a lenient parse.
  app.use(express.text({ type: ["application/json", "text/*"], limit: "256kb" }));
  app.use((req, _res, next) => {
    if (typeof req.body === "string") req.body = lenientJson(req.body);
    next();
  });
  app.use(express.urlencoded({ extended: true }));

  app.get("/health", (_req, res) => res.json({ ok: true, dryRun: cfg.DRY_RUN }));

  app.post("/webhooks/ghl/inbound", requireSecret(cfg.WEBHOOK_SECRET), async (req, res) => {
    const ev = parseInbound(req.body ?? {});
    if (!ev) return res.status(200).json({ status: "ignored" });
    try {
      const status = await setter.handleInbound(ev);
      res.status(200).json({ status });
    } catch (e) {
      console.error("inbound webhook failed", e);
      // 500 so GHL retries; dedupe makes the retry safe.
      res.status(500).json({ error: "failed" });
    }
  });

  // GHL workflow: "Pipeline Stage Changed" to Reschedule Intent -> Custom Webhook {"contact_id": "{{contact.id}}"}
  app.post("/webhooks/ghl/stage", requireSecret(cfg.WEBHOOK_SECRET), async (req, res) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const contactId = pick(b.contact_id, b.contactId, b.contact?.id);
    if (!contactId) return res.status(200).json({ status: "ignored" });
    try {
      res.status(200).json({ status: await setter.handleStageChange(contactId) });
    } catch (e) {
      console.error("stage webhook failed", e);
      res.status(500).json({ error: "failed" });
    }
  });

  // One-off: follow up with everyone currently in a stage. Open in a browser:
  //   /admin/kickoff?stage=Reschedule%20Intent&key=<ADMIN_SECRET>
  app.all("/admin/kickoff", requireSecret(cfg.ADMIN_SECRET), async (req, res) => {
    const stage = typeof req.query.stage === "string" ? req.query.stage : "";
    if (!stage.trim()) return res.status(400).json({ error: "add ?stage=<stage name>" });
    try {
      // Without &confirm=yes this only shows who would be texted.
      if (req.query.confirm !== "yes") {
        const leads = await setter.previewStage(stage.split(","));
        return res.json({ preview: true, count: leads.length, leads, note: "Nothing was sent. Add &confirm=yes to the link to text these leads." });
      }
      const contacts = await setter.kickoffStage(stage.split(","));
      res.json({
        queued: contacts.length,
        contacts,
        note: "Each lead still goes through the normal checks. Texts go out over the next few minutes; see /admin/conversations for results.",
      });
    } catch (e) {
      console.error("kickoff failed", e);
      res.status(500).json({ error: String(e) });
    }
  });

  // Cancel every kickoff follow-up that hasn't gone out yet.
  app.all("/admin/cancel-kickoff", requireSecret(cfg.ADMIN_SECRET), (_req, res) => {
    res.json({ cancelled: setter.cancelKickoffs() });
  });

  // Small read-only view of what the AI has been doing.
  app.get("/admin/conversations", requireSecret(cfg.ADMIN_SECRET), (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    res.json(store.list(status));
  });
  app.get("/admin/conversations/:contactId", requireSecret(cfg.ADMIN_SECRET), (req, res) => {
    const contactId = String(req.params.contactId);
    const convo = store.get(contactId);
    if (!convo) return res.status(404).json({ error: "not found" });
    res.json({ convo, messages: store.messages(contactId, 100) });
  });

  return app;
}
