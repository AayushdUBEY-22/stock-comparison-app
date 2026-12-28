/**
 * Market-data provider fallback tests (mocked fetch, no network).
 * Regression: on Render, Yahoo blocks the datacenter IP, so the base fetch
 * threw before a configured Finnhub/Alpha Vantage key was ever consulted
 * and prices were blank. A configured key must now serve the whole quote.
 * Unique symbols per test avoid the module-level 60s quote cache.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getQuote } from "../src/market.js";

type Handler = (url: string) => { status?: number; body: unknown } | null;

function mockFetch(handler: Handler) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(String(url));
    const r = handler(String(url));
    if (!r) throw new Error(`unexpected fetch: ${url}`);
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => r.body };
  });
  return calls;
}

const yahooDown: Handler = (url) =>
  url.includes("finance.yahoo.com") ? { status: 429, body: {} } : null;

function yahooOk(price: number, closes: number[]) {
  const now = Math.floor(Date.now() / 1000);
  return {
    chart: {
      result: [{
        meta: {
          regularMarketPrice: price, regularMarketTime: now, currency: "USD",
          longName: "Test Co", fiftyTwoWeekHigh: price * 1.2, fiftyTwoWeekLow: price * 0.8,
        },
        timestamp: closes.map((_, i) => now - (closes.length - i) * 86_400),
        indicators: { quote: [{ open: closes, high: closes, low: closes, close: closes, volume: closes.map(() => 1000) }] },
      }],
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("getQuote provider fallback", () => {
  it("Yahoo down + Finnhub key (candle premium) returns a labelled price-only quote", async () => {
    const now = Math.floor(Date.now() / 1000);
    mockFetch((url) => {
      if (url.includes("finance.yahoo.com")) return { status: 429, body: {} };
      if (url.includes("finnhub.io/api/v1/quote")) return { body: { c: 210.5, pc: 200, dp: 5.25, t: now } };
      if (url.includes("finnhub.io/api/v1/stock/candle")) return { status: 403, body: { error: "premium" } };
      return null;
    });
    const q = await getQuote("ZZFH1", { finnhub: "test-key", mode: "auto" });
    expect(q.price).toBe(210.5);
    expect(q.source).toBe("Finnhub");
    expect(q.changePercent).toBeCloseTo(5.25);
    expect(q.historyUnavailable).toBe(true);
    expect(q.closes).toEqual([]);
    expect(q.score).toBeNull();
  });

  it("Yahoo down + Finnhub key with candle history computes a score", async () => {
    const now = Math.floor(Date.now() / 1000);
    const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
    mockFetch((url) => {
      if (url.includes("finance.yahoo.com")) return { status: 403, body: {} };
      if (url.includes("finnhub.io/api/v1/quote")) return { body: { c: 129, pc: 128, t: now } };
      if (url.includes("finnhub.io/api/v1/stock/candle")) {
        return { body: { s: "ok", t: closes.map((_, i) => now - (30 - i) * 86_400), o: closes, h: closes, l: closes, c: closes, v: closes.map(() => 10) } };
      }
      return null;
    });
    const q = await getQuote("ZZFH2", { finnhub: "test-key", mode: "auto" });
    expect(q.price).toBe(129);
    expect(q.source).toBe("Finnhub");
    expect(q.historyUnavailable).toBe(false);
    expect(q.closes).toHaveLength(30);
    expect(q.score).not.toBeNull();
  });

  it("Yahoo down + Alpha Vantage key serves Indian symbol via BSE listing with history", async () => {
    const series: Record<string, Record<string, string>> = {};
    for (let i = 0; i < 15; i++) {
      const d = new Date(Date.now() - (14 - i) * 86_400_000).toISOString().slice(0, 10);
      const c = String(1000 + i * 10);
      series[d] = { "1. open": c, "2. high": c, "3. low": c, "4. close": c, "5. volume": "5000" };
    }
    const calls = mockFetch((url) => {
      if (url.includes("finance.yahoo.com")) return { status: 429, body: {} };
      if (url.includes("alphavantage.co")) return { body: { "Time Series (Daily)": series } };
      return null;
    });
    const q = await getQuote("ZZTEST.NS", { alphaVantage: "test-key", mode: "auto" });
    expect(calls.some((u) => u.includes("symbol=ZZTEST.BSE"))).toBe(true);
    expect(q.price).toBe(1140);
    expect(q.source).toBe("Alpha Vantage (BSE listing)");
    expect(q.currency).toBe("INR");
    expect(q.historyUnavailable).toBe(false);
    expect(q.closes).toHaveLength(15);
    expect(q.score).not.toBeNull();
  });

  it("Yahoo down + no key throws honestly (no fake price)", async () => {
    mockFetch(yahooDown);
    await expect(getQuote("ZZNONE", {})).rejects.toThrow(/provider HTTP 429/);
  });

  it("Yahoo down + key but fallback also fails throws with both reasons, no key leaked", async () => {
    mockFetch((url) => {
      if (url.includes("finance.yahoo.com")) return { status: 429, body: {} };
      if (url.includes("alphavantage.co")) return { body: { Note: "rate limit" } };
      return null;
    });
    const err = await getQuote("ZZFAIL.NS", { alphaVantage: "secret-test-key", mode: "auto" })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Yahoo failed/);
    expect((err as Error).message).toMatch(/Alpha Vantage quota/);
    expect((err as Error).message).not.toContain("secret-test-key");
  });

  it("Yahoo ok path unchanged: history from Yahoo, key only overrides price", async () => {
    const closes = Array.from({ length: 20 }, (_, i) => 50 + i);
    mockFetch((url) => {
      if (url.includes("finance.yahoo.com")) return { body: yahooOk(69, closes) };
      if (url.includes("finnhub.io/api/v1/quote")) return { body: { c: 70.25 } };
      return null;
    });
    const q = await getQuote("ZZOK1", { finnhub: "test-key", mode: "auto" });
    expect(q.price).toBe(70.25);
    expect(q.source).toBe("Finnhub");
    expect(q.closes).toEqual(closes);
    expect(q.historyUnavailable).toBeUndefined();
    expect(q.score).not.toBeNull();
  });

  it("Yahoo ok + no key returns the Yahoo quote as before", async () => {
    const closes = Array.from({ length: 20 }, (_, i) => 50 + i);
    mockFetch((url) => (url.includes("finance.yahoo.com") ? { body: yahooOk(69, closes) } : null));
    const q = await getQuote("ZZOK2", {});
    expect(q.price).toBe(69);
    expect(q.source).toBe("Yahoo Finance (public feed)");
  });
});
