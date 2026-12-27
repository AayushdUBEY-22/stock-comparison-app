import { buildApp } from "./app.js";
import { createStore } from "./store.js";
import { hashPassword } from "./crypto.js";

const store = createStore();
const app = buildApp(store);

// Seed owner from env (first boot only). In production set strong values.
const ownerEmail = process.env.OWNER_EMAIL;
const ownerPassword = process.env.OWNER_PASSWORD;
if (ownerEmail && ownerPassword) {
  const existing = await store.getUserByEmail(ownerEmail.toLowerCase());
  if (!existing) {
    const owner = await store.createUser(
      ownerEmail.toLowerCase(),
      process.env.OWNER_NAME ?? "Owner",
      hashPassword(ownerPassword),
      "owner",
    );
    await store.ensureSeed(owner.id);
    app.log.info({ email: ownerEmail }, "seeded owner account");
  }
}

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";
await app.listen({ port, host });
app.log.info({ port, host, store: store.kind }, "api listening");
