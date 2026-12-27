import { describe, expect, it } from "vitest";
import {
  loadTargetRows, money4, transformExport, type SourceExport,
} from "../src/migrate-export.js";

/** Fixture mirroring the real 2026-12-28 export shape/values. */
const fixture: SourceExport = {
  comparison: ["RELIANCE.NS", "TCS.NS", "INFY.NS", "HDFCBANK.NS", "TSLA"],
  watchlists: [{ name: "My watchlist", items: ["RELIANCE.NS", "TCS.NS", "AAPL", "NVDA"] }],
  wallets: [
    { currency: "INR", cash: 1000000, startingCash: 1000000 },
    { currency: "USD", cash: 100000, startingCash: 100000 },
  ],
  holdings: [],
  orders: [],
  alerts: [],
  providers: { alphavantageConfigured: true },
};

describe("transformExport", () => {
  it("counts the real export shape", () => {
    const { rows, report } = transformExport(fixture);
    expect(report.counts).toEqual({
      comparisonItems: 5, watchlists: 1, watchlistItems: 4, wallets: 2,
      holdings: 0, orders: 0, alerts: 0,
    });
    expect(report.anomalies).toEqual([]);
    expect(rows.wallets).toEqual([
      { currency: "INR", cash: "1000000.0000", startingCash: "1000000.0000" },
      { currency: "USD", cash: "100000.0000", startingCash: "100000.0000" },
    ]);
  });

  it("records configured provider as needs-reentry, never a key", () => {
    const { rows, report } = transformExport(fixture);
    expect(report.providerNeedsReentry).toEqual(["alpha_vantage"]);
    expect(rows.providerSettings.alphaVantageNeedsReentry).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/key/i);
  });

  it("dedupes, normalizes case, and reports anomalies", () => {
    const { rows, report } = transformExport({
      ...fixture,
      comparison: ["aapl", "AAPL", " tcs.ns ", "bad symbol!", ""],
      watchlists: [
        { name: "My watchlist", items: ["NVDA", "nvda"] },
        { name: "my watchlist", items: ["MSFT"] },
      ],
    });
    expect(rows.comparisonItems.map((i) => i.symbol)).toEqual(["AAPL", "TCS.NS"]);
    expect(rows.watchlists).toHaveLength(1);
    expect(rows.watchlists[0].items).toEqual([{ symbol: "NVDA" }]);
    expect(report.anomalies.length).toBeGreaterThanOrEqual(4);
  });

  it("enforces the comparison limit of 10", () => {
    const many = Array.from({ length: 12 }, (_, i) => `SYM${i}`);
    const { rows, report } = transformExport({ ...fixture, comparison: many });
    expect(rows.comparisonItems).toHaveLength(10);
    expect(report.anomalies.some((a) => a.includes("truncated"))).toBe(true);
  });

  it("rejects invalid currency and negative/invalid money", () => {
    const { rows, report } = transformExport({
      ...fixture,
      wallets: [
        { currency: "EUR", cash: 100, startingCash: 100 },
        { currency: "INR", cash: -5, startingCash: 100 },
        { currency: "USD", cash: Number.NaN, startingCash: 100 },
      ],
    });
    expect(rows.wallets).toEqual([]);
    expect(report.anomalies).toHaveLength(3);
  });

  it("rounds money to NUMERIC 4dp", () => {
    expect(money4(123.456789)).toBe("123.4568");
    expect(money4(0)).toBe("0.0000");
    expect(money4(-0.01)).toBeNull();
    expect(money4("10" as unknown)).toBeNull();
  });
});

describe("loadTargetRows", () => {
  function fakeExecutor() {
    const calls: { text: string; params?: unknown[] }[] = [];
    const exec = async (text: string, params?: unknown[]) => {
      calls.push({ text, params });
      if (text.startsWith("SELECT id FROM watchlists")) {
        return { rows: [{ id: "11111111-1111-1111-1111-111111111111" }] };
      }
      return { rows: [] };
    };
    return { calls, exec };
  }

  it("is idempotent: identical upsert statements on re-run, one transaction", async () => {
    const { rows } = transformExport(fixture);
    const owner = "00000000-0000-0000-0000-000000000001";
    const a = fakeExecutor();
    await loadTargetRows(a.exec, owner, rows);
    const b = fakeExecutor();
    await loadTargetRows(b.exec, owner, rows);
    expect(b.calls).toEqual(a.calls);
    expect(a.calls[0].text).toBe("BEGIN");
    expect(a.calls[a.calls.length - 1].text).toBe("COMMIT");
    const sql = a.calls.map((c) => c.text).join("\n");
    expect(sql).toContain("ON CONFLICT (user_id,symbol) DO NOTHING");
    expect(sql).toContain("ON CONFLICT (user_id,currency) DO UPDATE");
    expect(sql).toContain("provider_settings");
    expect(sql).toContain("NULL,NULL");
    // No key material ever reaches SQL params.
    expect(JSON.stringify(a.calls)).not.toMatch(/alphavantage.*key.*[A-Za-z0-9]{16}/i);
  });

  it("rolls back on error", async () => {
    const { rows } = transformExport(fixture);
    const calls: string[] = [];
    const exec = async (text: string) => {
      calls.push(text);
      if (text.includes("paper_wallets")) throw new Error("boom");
      if (text.startsWith("SELECT id FROM watchlists")) {
        return { rows: [{ id: "11111111-1111-1111-1111-111111111111" }] };
      }
      return { rows: [] };
    };
    await expect(
      loadTargetRows(exec, "00000000-0000-0000-0000-000000000001", rows),
    ).rejects.toThrow("boom");
    expect(calls[calls.length - 1]).toBe("ROLLBACK");
  });
});
