import { describe, expect, it } from "vitest";
import {
  applyBuy, applySell, basketPlan, bollinger, coachNudges, ema, holdingPnl,
  macd, marketOf, momentumScore, rsi, sipProjection, sma,
} from "../src/index.js";

const rising = Array.from({ length: 90 }, (_, i) => 100 + i * 1.5);
const falling = Array.from({ length: 90 }, (_, i) => 230 - i * 1.5);

describe("indicators", () => {
  it("sma/ema/rsi/macd/bollinger compute sane values", () => {
    expect(sma([1, 2, 3, 4], 2)).toBe(3.5);
    expect(ema(rising, 20)).toBeGreaterThan(ema(rising, 50)!);
    expect(rsi(rising)).toBe(100);
    expect(rsi(falling)).toBe(0);
    expect(macd(rising)!.macd).toBeGreaterThan(0);
    const b = bollinger(rising)!;
    expect(b.upper).toBeGreaterThan(b.middle);
    expect(b.lower).toBeLessThan(b.middle);
  });
  it("market segregation", () => {
    expect(marketOf("RELIANCE.NS")).toBe("IN");
    expect(marketOf("IDEAFORGE.BO")).toBe("IN");
    expect(marketOf("AAPL")).toBe("INTL");
  });
});

describe("momentum score", () => {
  it("rising series scores high, falling scores low, always 0-100", () => {
    const up = momentumScore(rising, 240, 95);
    const down = momentumScore(falling, 240, 95);
    expect(up.score).toBeGreaterThan(65);
    expect(down.score).toBeLessThan(35);
    expect(up.score).toBeLessThanOrEqual(100);
    expect(down.score).toBeGreaterThanOrEqual(0);
    expect(up.reasons.length).toBeGreaterThan(0);
    expect(down.cautions.length).toBeGreaterThan(0);
  });
});

describe("paper trading maths", () => {
  it("average price, realised pnl, holding pnl", () => {
    let h = applyBuy(null, "RELIANCE.NS", 10, 100);
    h = applyBuy(h, "RELIANCE.NS", 10, 120);
    expect(h.quantity).toBe(20);
    expect(h.avgPrice).toBe(110);
    const { holding, realisedPnl } = applySell(h, 5, 130);
    expect(realisedPnl).toBe(100);
    expect(holding!.quantity).toBe(15);
    const pnl = holdingPnl(holding!, 121);
    expect(pnl.pnlPercent).toBeCloseTo(10, 5);
    expect(() => applySell(holding!, 999, 1)).toThrow(/insufficient/);
  });
  it("basket equal-weight whole shares", () => {
    const plan = basketPlan(["A", "B"], { A: 100, B: 300 }, 1200);
    expect(plan).toEqual([
      { symbol: "A", quantity: 6, price: 100, cost: 600 },
      { symbol: "B", quantity: 2, price: 300, cost: 600 },
    ]);
  });
});

describe("coach + sip", () => {
  it("concentration and benchmark nudges", () => {
    const nudges = coachNudges({
      holdings: [{ symbol: "AAPL", currentValue: 900, pnlPercent: 5, rsi: 80, score: 80 }],
      portfolioReturnPercent: 4, benchmarkReturnPercent: 9, benchmarkName: "NIFTY 50",
    });
    expect(nudges.some((n) => n.includes("concentration"))).toBe(true);
    expect(nudges.some((n) => n.includes("trailing"))).toBe(true);
  });
  it("sip projection maths", () => {
    const s = sipProjection(10_000, 10, 12);
    expect(s.invested).toBe(1_200_000);
    expect(s.estimatedValue).toBeGreaterThan(s.invested);
    expect(s.assumption).toContain("not a promise");
  });
});
