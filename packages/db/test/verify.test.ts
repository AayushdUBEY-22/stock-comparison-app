import { describe, expect, it } from "vitest";
import {
  fetchTargetSnapshot, loadTargetRows, transformExport, verifyMigration,
  type SourceExport, type TargetSnapshot,
} from "../src/migrate-export.js";

const rich: SourceExport = {
  comparison: ["RELIANCE.NS", "AAPL"],
  watchlists: [{ name: "My watchlist", items: ["TCS.NS", "NVDA"] }],
  wallets: [
    { currency: "INR", cash: 950000.5, startingCash: 1000000 },
    { currency: "USD", cash: 99000, startingCash: 100000 },
  ],
  holdings: [{ symbol: "RELIANCE.NS", quantity: 10, avgPrice: 2400.25 }],
  orders: [{
    symbol: "RELIANCE.NS", side: "buy", quantity: 10, price: 2400.25,
    currency: "INR", idempotencyKey: "order-1",
  }],
  alerts: [{ symbol: "AAPL", condition: "above", targetPrice: 300 }],
  providers: { alphavantageConfigured: true, finnhubConfigured: false },
};

function matchingSnapshot(): TargetSnapshot {
  return {
    comparisonSymbols: ["AAPL", "RELIANCE.NS"],
    watchlists: [{ name: "My watchlist", items: ["NVDA", "TCS.NS"] }],
    wallets: [
      { currency: "INR", cash: "950000.5000" },
      { currency: "USD", cash: "99000.0000" },
    ],
    holdings: [{ symbol: "RELIANCE.NS", quantity: 10, avgPrice: "2400.2500" }],
    orderIdempotencyKeys: ["order-1"],
    alerts: [{ symbol: "AAPL", condition: "above", targetPrice: "300.0000" }],
    providerKeysPresent: { finnhub: false, alphaVantage: false },
  };
}

describe("verifyMigration (Phase 5 parity)", () => {
  it("passes when target matches export exactly", () => {
    const { rows } = transformExport(rich);
    const result = verifyMigration(rows, matchingSnapshot());
    expect(result.ok).toBe(true);
    expect(result.mismatches).toEqual([]);
  });

  it("flags missing comparison symbol, wallet drift and missing alert", () => {
    const { rows } = transformExport(rich);
    const snap = matchingSnapshot();
    snap.comparisonSymbols = ["AAPL"];
    snap.wallets[0].cash = "1.0000";
    snap.alerts = [];
    const result = verifyMigration(rows, snap);
    expect(result.ok).toBe(false);
    expect(result.mismatches.join(" ")).toMatch(/comparison symbols/);
    expect(result.mismatches.join(" ")).toMatch(/wallet INR/);
    expect(result.mismatches.join(" ")).toMatch(/alerts count/);
  });

  it("owner re-entered provider key is not a mismatch; missing row is", () => {
    const { rows } = transformExport(rich);
    const snap = matchingSnapshot();
    snap.providerKeysPresent = { finnhub: false, alphaVantage: true };
    expect(verifyMigration(rows, snap).ok).toBe(true);
    snap.providerKeysPresent = null;
    const result = verifyMigration(rows, snap);
    expect(result.ok).toBe(false);
    expect(result.mismatches.join(" ")).toMatch(/provider_settings/);
  });

  it("fetchTargetSnapshot maps rows and never selects key values", async () => {
    const sqlSeen: string[] = [];
    const exec = async (text: string) => {
      sqlSeen.push(text);
      if (text.includes("comparison_items")) return { rows: [{ symbol: "AAPL" }] };
      if (text.includes("FROM watchlists")) return { rows: [{ name: "L", items: ["TCS.NS"] }] };
      if (text.includes("paper_wallets")) return { rows: [{ currency: "INR", cash: "5.0000" }] };
      if (text.includes("paper_holdings")) return { rows: [] };
      if (text.includes("paper_orders")) return { rows: [{ idempotency_key: "k1" }] };
      if (text.includes("price_alerts")) return { rows: [] };
      if (text.includes("provider_settings")) {
        return { rows: [{ finnhub_present: false, alpha_present: true }] };
      }
      return { rows: [] };
    };
    const snap = await fetchTargetSnapshot(exec, "00000000-0000-0000-0000-000000000001");
    expect(snap.comparisonSymbols).toEqual(["AAPL"]);
    expect(snap.watchlists).toEqual([{ name: "L", items: ["TCS.NS"] }]);
    expect(snap.providerKeysPresent).toEqual({ finnhub: false, alphaVantage: true });
    const sql = sqlSeen.join("\n");
    expect(sql).toContain("IS NOT NULL");
    expect(sql).not.toMatch(/SELECT[^;]*key_encrypted\s*(,|FROM)/);
  });

  it("partial failure mid-load rolls back and re-run is identical (no partial state)", async () => {
    const { rows } = transformExport(rich);
    const owner = "00000000-0000-0000-0000-000000000001";
    let failAt = 3;
    const calls: string[] = [];
    const flaky = async (text: string) => {
      calls.push(text);
      if (failAt-- === 0) throw new Error("connection lost");
      if (text.startsWith("SELECT id FROM watchlists")) {
        return { rows: [{ id: "11111111-1111-1111-1111-111111111111" }] };
      }
      return { rows: [] };
    };
    await expect(loadTargetRows(flaky, owner, rows)).rejects.toThrow("connection lost");
    expect(calls[calls.length - 1]).toBe("ROLLBACK");
    expect(calls).not.toContain("COMMIT");
    // Re-run after failure: full statement sequence, single transaction.
    const ok: string[] = [];
    const good = async (text: string) => {
      ok.push(text);
      if (text.startsWith("SELECT id FROM watchlists")) {
        return { rows: [{ id: "11111111-1111-1111-1111-111111111111" }] };
      }
      return { rows: [] };
    };
    await loadTargetRows(good, owner, rows);
    await loadTargetRows(good, owner, rows);
    expect(ok[0]).toBe("BEGIN");
    expect(ok.filter((t) => t === "COMMIT")).toHaveLength(2);
  });
});
