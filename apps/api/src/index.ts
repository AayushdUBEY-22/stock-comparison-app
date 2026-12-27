import { buildApp } from "./app.js";
import { createStore } from "./store.js";
import { hashPassword } from "./crypto.js";

const store = createStore();
const app = buildApp(store);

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
