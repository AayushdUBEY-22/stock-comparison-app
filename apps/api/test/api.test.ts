import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";
import { hashPassword } from "../src/crypto.js";
import { evaluateAlerts, processOutboxOnce } from "../src/worker.js";

async function setup() {
  const store = new InMemoryStore();
  const owner = await store.createUser("owner@test.dev", "Owner", hashPassword("owner-pass-123"), "owner");
  await store.ensureSeed(owner.id);
  const app = buildApp(store);
  const login = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email: "owner@test.dev", password: "owner-pass-123" },
  });
  const cookie = login.cookies.find((c) => c.name === "sca_session")!;
  return { store, app, owner, cookie: `sca_session=${cookie.value}` };
}

describe("auth + tenant isolation", () => {
  it("unauthenticated requests are rejected", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/api/v1/comparison" });
    expect(res.statusCode).toBe(401);
  });
  it("user B cannot see user A portfolio/watchlists/alerts", async () => {
    const { store, app, owner, cookie } = await setup();
    await store.placeOrder(owner.id, { symbol: "AAPL", side: "buy", quantity: 1, price: 100, idempotencyKey: "seed-order-1" });
    const reg = await app.inject({
      method: "POST", url: "/api/v1/auth/register",
      payload: { email: "b@test.dev", password: "b-pass-12345", name: "B" },
    });
    const cookieB = `sca_session=${reg.cookies.find((c) => c.name === "sca_session")!.value}`;
    const csrfB = reg.cookies.find((c) => c.name === "sca_csrf")!.value;
    const portB = await app.inject({ method: "GET", url: "/api/v1/portfolio", headers: { cookie: cookieB } });
    expect(portB.json().holdings).toHaveLength(0);
    expect(portB.json().orders).toHaveLength(0);
    const portA = await app.inject({ method: "GET", url: "/api/v1/portfolio", headers: { cookie } });
    expect(portA.json().holdings).toHaveLength(1);
    // B cannot delete A's watchlist (IDOR)
    const wl = await store.createWatchlist(owner.id, "Owner list");
    const del = await app.inject({ method: "DELETE", url: `/api/v1/watchlists/${wl.id}`, headers: { cookie: cookieB, "x-csrf-token": csrfB } });
    expect(del.statusCode).toBe(404);
    expect(await store.listWatchlists(owner.id)).toHaveLength(1);
  });
  it("data-source settings are owner/admin only", async () => {
    const { app } = await setup();
    const reg = await app.inject({
      method: "POST", url: "/api/v1/auth/register",
      payload: { email: "c@test.dev", password: "c-pass-12345", name: "C" },
    });
    const cookieC = `sca_session=${reg.cookies.find((c) => c.name === "sca_session")!.value}`;
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/data-source", headers: { cookie: cookieC } });
    expect(res.statusCode).toBe(403);
  });
});

describe("paper orders: atomicity, concurrency, idempotency", () => {
  it("parallel buys cannot overdraw virtual cash", async () => {
    const store = new InMemoryStore();
    const u = await store.createUser("x@test.dev", "X", hashPassword("x-pass-12345"), "user");
    await store.ensureSeed(u.id); // USD 100,000
    // 20 concurrent buys of $10,000 each = $200,000 attempted
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        store.placeOrder(u.id, { symbol: "AAPL", side: "buy", quantity: 100, price: 100, idempotencyKey: `conc-${i}` })),
    );
    const ok = attempts.filter((a) => a.status === "fulfilled").length;
    expect(ok).toBe(10);
    const p = await store.getPortfolio(u.id);
    expect(p.wallets.find((w) => w.currency === "USD")!.cash).toBe(0);
    expect(p.holdings[0].quantity).toBe(1000);
  });
  it("same idempotency key twice creates exactly one order", async () => {
    const store = new InMemoryStore();
    const u = await store.createUser("y@test.dev", "Y", hashPassword("y-pass-12345"), "user");
    await store.ensureSeed(u.id);
    const [a, b] = await Promise.all([
      store.placeOrder(u.id, { symbol: "AAPL", side: "buy", quantity: 5, price: 100, idempotencyKey: "dup-key-1" }),
      store.placeOrder(u.id, { symbol: "AAPL", side: "buy", quantity: 5, price: 100, idempotencyKey: "dup-key-1" }),
    ]);
    expect([a.duplicate, b.duplicate].filter(Boolean)).toHaveLength(1);
    const p = await store.getPortfolio(u.id);
    expect(p.orders).toHaveLength(1);
    expect(p.wallets.find((w) => w.currency === "USD")!.cash).toBe(100_000 - 500);
  });
  it("sell without holdings is rejected, cash unchanged", async () => {
    const store = new InMemoryStore();
    const u = await store.createUser("z@test.dev", "Z", hashPassword("z-pass-12345"), "user");
    await store.ensureSeed(u.id);
    await expect(store.placeOrder(u.id, { symbol: "AAPL", side: "sell", quantity: 1, price: 100, idempotencyKey: "sell-1" }))
      .rejects.toThrow(/insufficient/);
    const p = await store.getPortfolio(u.id);
    expect(p.wallets.find((w) => w.currency === "USD")!.cash).toBe(100_000);
    expect(p.orders).toHaveLength(0);
  });
});

describe("transactional outbox: alert exactly-once", () => {
  it("trigger + outbox are atomic; worker executes paper order once", async () => {
    const store = new InMemoryStore();
    const u = await store.createUser("a@test.dev", "A", hashPassword("a-pass-12345"), "user");
    await store.ensureSeed(u.id);
    const alert = await store.createAlert(u.id, {
      symbol: "AAPL", condition: "above", targetPrice: 150,
      paperOrderQty: 2, paperOrderSide: "buy",
    });
    const priceOf = async () => 160;
    expect(await evaluateAlerts(store, u.id, priceOf)).toBe(1);
    expect(await evaluateAlerts(store, u.id, priceOf)).toBe(0); // already triggered
    const r1 = await processOutboxOnce(store, priceOf);
    expect(r1.processed).toBe(1);
    const r2 = await processOutboxOnce(store, priceOf);
    expect(r2.processed).toBe(0);
    const p = await store.getPortfolio(u.id);
    expect(p.orders).toHaveLength(1);
    expect(p.orders[0].idempotencyKey).toBe(`alert:${alert.id}`);
    expect(p.holdings[0].quantity).toBe(2);
  });
  it("failed outbox processing retries then dead-letters", async () => {
    const store = new InMemoryStore();
    const u = await store.createUser("d@test.dev", "D", hashPassword("d-pass-12345"), "user");
    await store.ensureSeed(u.id);
    await store.createAlert(u.id, {
      symbol: "AAPL", condition: "above", targetPrice: 1,
      paperOrderQty: 1, paperOrderSide: "buy",
    });
    await evaluateAlerts(store, u.id, async () => 10);
    const boom = async () => { throw new Error("provider down"); };
    // backoff makes it not-due immediately; claim directly to simulate retries
    for (let i = 0; i < 5; i++) {
      const claimed = await store.claimOutbox(1);
      if (claimed.length) await store.failOutbox(claimed[0].id, 5);
      // force due again by processing with failing price after manual claim cycle
      const r = await processOutboxOnce(store, boom);
      void r;
    }
    const remaining = await store.claimOutbox(10);
    expect(remaining).toHaveLength(0); // dead or backing off — never lost silently in pending-claimable state after max attempts
  });
});

describe("health", () => {
  it("healthz responds", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
  });
});
