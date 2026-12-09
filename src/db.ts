import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type ConvoStatus =
  | "active" // the AI is handling this reschedule
  | "booked" // appointment moved, done
  | "handoff" // waiting on a human
  | "not_interested"
  | "ignored"; // text was not about rescheduling; left for the team

/** One reschedule conversation per contact. */
export interface Convo {
  contact_id: string;
  appointment_id: string | null;
  calendar_id: string | null;
  status: ConvoStatus;
  reply_due_at: number | null; // epoch ms: inbound text waiting for an AI reply
  kickoff: number; // 1 = the team just moved this lead into the reschedule stage; the AI may text first
  ai_replies: number;
  pitched_start: string | null; // the last time the AI offered
  booked_start: string | null;
  handoff_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface Message {
  contact_id: string;
  direction: "inbound" | "outbound";
  body: string;
  created_at: number;
}

export class Store {
  db: Database.Database;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS convos (
        contact_id TEXT PRIMARY KEY,
        appointment_id TEXT,
        calendar_id TEXT,
        status TEXT NOT NULL,
        reply_due_at INTEGER,
        kickoff INTEGER NOT NULL DEFAULT 0,
        ai_replies INTEGER NOT NULL DEFAULT 0,
        pitched_start TEXT,
        booked_start TEXT,
        handoff_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contact_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_contact ON messages(contact_id, id);
      -- Webhook de-duplication so a retried webhook never double-texts.
      CREATE TABLE IF NOT EXISTS seen_events (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
    `);
    // Older databases: add the kickoff column if missing.
    const cols = this.db.prepare("PRAGMA table_info(convos)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "kickoff")) this.db.exec("ALTER TABLE convos ADD COLUMN kickoff INTEGER NOT NULL DEFAULT 0");
  }

  /** True the first time an id is seen, false on repeats. */
  markSeen(id: string, now = Date.now()): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO seen_events (id, created_at) VALUES (?, ?)").run(id, now).changes === 1;
  }

  get(contactId: string): Convo | undefined {
    return this.db.prepare("SELECT * FROM convos WHERE contact_id = ?").get(contactId) as Convo | undefined;
  }

  put(c: Convo): void {
    this.db
      .prepare(
        `INSERT INTO convos (contact_id, appointment_id, calendar_id, status, reply_due_at, kickoff, ai_replies, pitched_start,
           booked_start, handoff_reason, created_at, updated_at)
         VALUES (@contact_id, @appointment_id, @calendar_id, @status, @reply_due_at, @kickoff, @ai_replies, @pitched_start,
           @booked_start, @handoff_reason, @created_at, @updated_at)
         ON CONFLICT(contact_id) DO UPDATE SET
           appointment_id=@appointment_id, calendar_id=@calendar_id, status=@status, reply_due_at=@reply_due_at, kickoff=@kickoff,
           ai_replies=@ai_replies, pitched_start=@pitched_start, booked_start=@booked_start, handoff_reason=@handoff_reason, updated_at=@updated_at`,
      )
      .run(c);
  }

  update(contactId: string, patch: Partial<Convo>, now = Date.now()): Convo {
    const cur = this.get(contactId);
    if (!cur) throw new Error(`No conversation for ${contactId}`);
    const next = { ...cur, ...patch, updated_at: now };
    this.put(next);
    return next;
  }

  cancelKickoffs(now: number): number {
    return this.db
      .prepare("UPDATE convos SET reply_due_at = NULL, kickoff = 0, updated_at = ? WHERE kickoff = 1 AND reply_due_at IS NOT NULL")
      .run(now).changes;
  }

  dueReplies(now: number): Convo[] {
    return this.db.prepare("SELECT * FROM convos WHERE status = 'active' AND reply_due_at IS NOT NULL AND reply_due_at <= ?").all(now) as Convo[];
  }

  addMessage(m: Message): void {
    this.db.prepare("INSERT INTO messages (contact_id, direction, body, created_at) VALUES (@contact_id, @direction, @body, @created_at)").run(m);
  }

  messages(contactId: string, limit = 30): Message[] {
    const rows = this.db
      .prepare("SELECT contact_id, direction, body, created_at FROM messages WHERE contact_id = ? ORDER BY id DESC LIMIT ?")
      .all(contactId, limit) as Message[];
    return rows.reverse();
  }

  list(status?: string): Convo[] {
    return (
      status
        ? this.db.prepare("SELECT * FROM convos WHERE status = ? ORDER BY updated_at DESC LIMIT 500").all(status)
        : this.db.prepare("SELECT * FROM convos ORDER BY updated_at DESC LIMIT 500").all()
    ) as Convo[];
  }
}
