import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CATALOG } from "../src/market.js";
import { InMemoryStore } from "../src/store.js";
import { hashPassword } from "../src/crypto.js";
import { marketOf } from "@sca/domain";

/** Phase 5 feature-parity tests vs the original Muse app. */
describe("catalog parity", () => {
  it("matches original catalog size and IN/INTL segregation (90/77 = 167)", () => {
    const indian = CATALOG.filter((c) => c.market === "IN");
    const intl = CATALOG.filter((c) => c.market === "INTL");
    expect(indian).toHaveLength(90);
    expect(intl).toHaveLength(77);
    expect(CATALOG).toHaveLength(167);
  });

  it("no duplicate or dead symbols; market tag agrees with symbol suffix", () => {
    const symbols = CATALOG.map((c) => c.symbol);
    expect(new Set(symbols).size).toBe(symbols.length);
    expect(symbols).not.toContain("SQ"); // dead ticker, replaced by XYZ
    expect(symbols).not.toContain("TATAMOTORS.NS");
    expect(symbols).not.toContain("ZOMATO.NS");
    for (const c of CATALOG) expect(marketOf(c.symbol)).toBe(c.market);
  });
});

describe("API surface parity (documented endpoints exist + auth-gated)", () => {
  const gated: [string, string][] = [
    ["GET", "/api/v1/catalog"], ["GET", "/api/v1/search?q=apple"],
    ["GET", "/api/v1/comparison"], ["POST", "/api/v1/comparison"],
    ["DELETE", "/api/v1/comparison/AAPL"],
    ["GET", "/api/v1/stocks/AAPL/detail"],
    ["GET", "/api/v1/watchlists"], ["POST", "/api/v1/watchlists"],
    ["PUT", "/api/v1/watchlists/some-id"], ["DELETE", "/api/v1/watchlists/some-id"],
    ["POST", "/api/v1/watchlists/some-id/items"],
    ["DELETE", "/api/v1/watchlists/some-id/items/AAPL"],
    ["GET", "/api/v1/portfolio"], ["POST", "/api/v1/portfolio/orders"],
    ["POST", "/api/v1/portfolio/basket"], ["POST", "/api/v1/portfolio/reset"],
    ["GET", "/api/v1/alerts"], ["POST", "/api/v1/alerts"],
    ["DELETE", "/api/v1/alerts/some-id"],
    ["GET", "/api/v1/coach"], ["POST", "/api/v1/simulate/sip"],
    ["GET", "/api/v1/settings/data-source"], ["PUT", "/api/v1/settings/data-source"],
    ["GET", "/api/v1/auth/me"], ["GET", "/api/v1/auth/sessions"],
  ];
  it("every parity endpoint rejects unauthenticated requests with 401", async () => {
    const app = buildApp(new InMemoryStore());
    for (const [method, url] of gated) {
      const res = await app.inject({ method: method as never, url, payload: {} });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});

describe("comparison + watchlist parity behaviour", () => {
  it("comparison limit is 10 and duplicates are ignored", async () => {
    const store = new InMemoryStore();
    const user = await store.createUser("p@test.dev", "P", hashPassword("p-pass-12345"), "user");
    for (let i = 0; i < 10; i++) await store.addComparison(user.id, `SYM${i}`);
    await store.addComparison(user.id, "SYM0"); // duplicate: no-op
    await expect(store.addComparison(user.id, "SYM10")).rejects.toThrow(/limit is 10/);
    expect(await store.getComparison(user.id)).toHaveLength(10);
  });

  it("watchlist rename works for owner and is IDOR-safe", async () => {
    const store = new InMemoryStore();
    const a = await store.createUser("a@test.dev", "A", hashPassword("a-pass-12345"), "user");
    const b = await store.createUser("b@test.dev", "B", hashPassword("b-pass-12345"), "user");
    const wl = await store.createWatchlist(a.id, "Old name");
    expect(await store.renameWatchlist(b.id, wl.id, "Hijacked")).toBe(false);
    expect(await store.renameWatchlist(a.id, wl.id, "New name")).toBe(true);
    expect((await store.listWatchlists(a.id))[0].name).toBe("New name");
  });
});
