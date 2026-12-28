import { buildApp } from "./app.js";
import { createStore, PgStore } from "./store.js";
import { hashPassword } from "./crypto.js";
import { processOutboxOnce } from "./worker.js";

const store = createStore();
const app = buildApp(store);

// Phase 6 staging (hosts without compose initdb, e.g. Render): apply the
// idempotent migrations on boot when explicitly enabled.
if (process.env.RUN_MIGRATIONS_ON_BOOT === "1") {
  if (store instanceof PgStore) {
    const applied = await store.initSchema();
    app.log.info({ applied }, "schema migrations applied (idempotent)");
  } else {
    app.log.warn("RUN_MIGRATIONS_ON_BOOT=1 but store is in-memory; skipping");
  }
}

// Owner bootstrap (Phase 4): seed ONLY when zero users exist; refuse weak
// passwords in production; remove OWNER_* env vars after first boot.
const ownerEmail = process.env.OWNER_EMAIL;
const ownerPassword = process.env.OWNER_PASSWORD;
const WEAK = new Set(["password", "owner@example.com", "change-me", "admin", "letmein"]);
if (ownerEmail && ownerPassword) {
  if (process.env.NODE_ENV === "production" && (ownerPassword.length < 16 || WEAK.has(ownerPassword.toLowerCase()))) {
    throw new Error("Refusing to boot: OWNER_PASSWORD must be >=16 chars and not a known default in production");
  }
  if ((await store.countUsers()) === 0) {
    const owner = await store.createUser(
      ownerEmail.toLowerCase(),
      process.env.OWNER_NAME ?? "Owner",
      hashPassword(ownerPassword),
      "owner",
    );
    await store.ensureSeed(owner.id);
    await store.audit(owner.id, "auth.bootstrap", {});
    app.log.info("seeded owner account; remove OWNER_EMAIL/OWNER_PASSWORD env vars now");
  }
}

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";
await app.listen({ port, host });
app.log.info({ port, host, store: store.kind }, "api listening");

// Single-service mode (Phase 6 staging free tier has no free background
// worker): run outbox processing + security purge inside the API process.
// Compose/production keep the separate worker service; do not enable both
// against the same DB unless needed (claims are SKIP LOCKED, so it is safe,
// just redundant).
if (process.env.RUN_WORKER_IN_PROCESS === "1") {
  const intervalMs = Number(process.env.WORKER_INTERVAL_MS ?? 30_000);
  const tick = async () => {
    try {
      await store.purgeSecurityData().catch(() => undefined);
      const r = await processOutboxOnce(store);
      if (r.processed || r.failed) app.log.info({ ...r }, "outbox tick (in-process worker)");
    } catch (err) {
      app.log.error({ err: String(err) }, "outbox tick failed (in-process worker)");
    }
  };
  void tick();
  setInterval(tick, intervalMs);
  app.log.info({ intervalMs }, "in-process outbox worker started");
}
