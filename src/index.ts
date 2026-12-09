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

app.listen(cfg.PORT, () => {
  console.log(`AI setter listening on :${cfg.PORT}${cfg.DRY_RUN ? " (DRY_RUN: texts are logged, not sent)" : ""}`);
});
