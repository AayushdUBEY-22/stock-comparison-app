import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
const sql2 = readFileSync(new URL("../migrations/0002_security.sql", import.meta.url), "utf8");

describe("postgres migration integrity", () => {
  it("creates all core tables", () => {
    for (const t of [
      "users", "sessions", "comparison_items", "watchlists", "watchlist_items",
      "snapshots", "paper_wallets", "paper_holdings", "paper_orders",
      "price_alerts", "outbox_events", "provider_settings", "audit_log",
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
    }
  });
  it("tenant isolation: user_id FKs with cascade", () => {
    expect(sql.match(/user_id uuid NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/g)?.length)
      .toBeGreaterThanOrEqual(8);
  });
  it("constraints: checks, numeric money, idempotency unique", () => {
    expect(sql).toContain("UNIQUE (user_id, idempotency_key)");
    expect(sql).toContain("numeric(18,4)");
    expect(sql).toContain("CHECK (cash >= 0)");
    expect(sql).toContain("CHECK (quantity > 0)");
    expect(sql).toContain("CHECK (side IN ('buy','sell'))");
    expect(sql).toContain("CHECK (status IN ('pending','processing','done','dead'))");
  });
  it("indexes for hot paths", () => {
    expect(sql).toContain("outbox_events_status_next_idx");
    expect(sql).toContain("price_alerts_user_status_idx");
    expect(sql).toContain("paper_orders_user_created_idx");
  });
  it("no secrets or proprietary runtime references", () => {
    expect(sql.toLowerCase()).not.toContain("hatch");
    expect(sql).not.toMatch(/api[_-]?key\s*=\s*['"][A-Za-z0-9]/);
  });
  it("0002 security migration is additive only", () => {
    expect(sql2).toContain("ADD COLUMN IF NOT EXISTS last_seen_at");
    expect(sql2).toContain("ADD COLUMN IF NOT EXISTS csrf_token_hash");
    expect(sql2).toContain("CREATE TABLE IF NOT EXISTS rate_limits");
    expect(sql2).toContain("CREATE TABLE IF NOT EXISTS password_reset_tokens");
    expect(sql2).not.toMatch(/DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM/i);
  });
});
