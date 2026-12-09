import { ClaudeAgent } from "./agent.js";
import { loadConfig } from "./config.js";
import { Store } from "./db.js";
import { GhlClient } from "./ghl.js";
import { buildServer } from "./server.js";
import { Setter } from "./setter.js";

const cfg = loadConfig();
if (!cfg.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is required");

const store = new Store(cfg.DATABASE_PATH);
const setter = new Setter(cfg, store, new GhlClient(cfg), new ClaudeAgent(cfg));
const app = buildServer(cfg, store, setter);

// Kickoffs are one-off. Anything a kickoff queued before a restart is cancelled, never sent later.
const cancelled = setter.cancelKickoffs();
if (cancelled) console.log(`cancelled ${cancelled} queued kickoff follow-ups on startup`);

// Replies are debounced: the webhook queues them, this loop sends them once due.
let running = false;
setInterval(async () => {
  if (running) return;
  running = true;
  try {
    await setter.processDue();
  } finally {
    running = false;
  }
}, 3000);

// Every 2 minutes: hand leads newly moved into the reschedule stage to the AI.
let polling = false;
const poll = async () => {
  if (polling) return;
  polling = true;
  try {
    await setter.pollRescheduleStage();
  } catch (e) {
    console.error("stage poll failed", e);
  } finally {
    polling = false;
  }
};
void poll();
setInterval(poll, 120_000);

app.listen(cfg.PORT, () => {
  console.log(`AI setter listening on :${cfg.PORT}${cfg.DRY_RUN ? " (DRY_RUN: texts are logged, not sent)" : ""}`);
});
