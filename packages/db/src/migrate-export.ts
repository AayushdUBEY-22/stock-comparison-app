/**
 * Phase 3 migration tooling: pure transform of a Muse-app export JSON into
 * normalized PostgreSQL target rows, plus an idempotent parameterized loader.
 *
 * Security rules:
 * - Provider API keys are NEVER imported. The source export only carries a
 *   boolean "configured" flag (values are masked/non-exportable), so the
 *   target records the provider as needs-reentry with a NULL key column.
 * - No secrets or personal data are logged by this module; the report carries
 *   counts and anomaly descriptions only.
 */

export type Currency = "INR" | "USD";

export interface ExportHolding {
  symbol: string;
  quantity: number;
  avgPrice: number;
}
export interface ExportOrder {
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  price: number;
  currency: string;
  idempotencyKey: string;
}
export interface ExportAlert {
  symbol: string;
  condition: "above" | "below";
  targetPrice: number;
  paperOrderQty?: number | null;
  paperOrderSide?: "buy" | "sell" | null;
}

export interface SourceExport {
  comparison: string[];
  watchlists: { name: string; items: string[] }[];
  wallets: { currency: string; cash: number; startingCash: number }[];
  holdings: ExportHolding[];
  orders: ExportOrder[];
  alerts: ExportAlert[];
  providers: { alphavantageConfigured: boolean; finnhubConfigured?: boolean };
}

export interface TargetRows {
  comparisonItems: { symbol: string }[];
  watchlists: { name: string; items: { symbol: string }[] }[];
  /** startingCash is retained for the report; paper_wallets has no such column. */
  wallets: { currency: Currency; cash: string; startingCash: string }[];
  holdings: { symbol: string; quantity: number; avgPrice: string }[];
  orders: {
    symbol: string; side: "buy" | "sell"; quantity: number;
    price: string; currency: Currency; idempotencyKey: string;
  }[];
  alerts: {
    symbol: string; condition: "above" | "below"; targetPrice: string;
    paperOrderQty: number | null; paperOrderSide: "buy" | "sell" | null;
  }[];
  providerSettings: {
    mode: "auto";
    alphaVantageNeedsReentry: boolean;
    finnhubNeedsReentry: boolean;
  };
}

export interface MigrationReport {
  counts: {
    comparisonItems: number;
    watchlists: number;
    watchlistItems: number;
    wallets: number;
    holdings: number;
    orders: number;
    alerts: number;
  };
  anomalies: string[];
  providerNeedsReentry: string[];
}

const SYMBOL_RE = /^[A-Z0-9][A-Z0-9.\-^=]{0,24}$/;
export const COMPARISON_LIMIT = 10;

export function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

/** Round to NUMERIC(18,4) as a string; null when invalid or negative. */
export function money4(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return (Math.round(value * 10000) / 10000).toFixed(4);
}

function dedupeSymbols(
  raw: unknown[], label: string, anomalies: string[], limit?: number,
): { symbol: string }[] {
  const seen = new Set<string>();
  const out: { symbol: string }[] = [];
  for (const item of raw) {
    const symbol = normalizeSymbol(item);
    if (!symbol) {
      anomalies.push(`${label}: dropped invalid symbol ${JSON.stringify(item)}`);
      continue;
    }
    if (seen.has(symbol)) {
      anomalies.push(`${label}: dropped duplicate symbol ${symbol}`);
      continue;
    }
    seen.add(symbol);
    out.push({ symbol });
  }
  if (limit !== undefined && out.length > limit) {
    anomalies.push(`${label}: truncated ${out.length} -> ${limit} (comparison limit)`);
    return out.slice(0, limit);
  }
  return out;
}

export function transformExport(src: SourceExport): { rows: TargetRows; report: MigrationReport } {
  const anomalies: string[] = [];

  const comparisonItems = dedupeSymbols(src.comparison ?? [], "comparison", anomalies, COMPARISON_LIMIT);

  const watchlists: TargetRows["watchlists"] = [];
  const seenNames = new Set<string>();
  for (const w of src.watchlists ?? []) {
    const name = typeof w?.name === "string" ? w.name.trim() : "";
    if (!name) { anomalies.push("watchlists: dropped watchlist with empty name"); continue; }
    if (seenNames.has(name.toLowerCase())) {
      anomalies.push(`watchlists: dropped duplicate watchlist name "${name}"`);
      continue;
    }
    seenNames.add(name.toLowerCase());
    watchlists.push({ name, items: dedupeSymbols(w.items ?? [], `watchlist "${name}"`, anomalies) });
  }

  const wallets: TargetRows["wallets"] = [];
  const seenCurrencies = new Set<string>();
  for (const w of src.wallets ?? []) {
    const currency = typeof w?.currency === "string" ? w.currency.trim().toUpperCase() : "";
    if (currency !== "INR" && currency !== "USD") {
      anomalies.push(`wallets: dropped unsupported currency ${JSON.stringify(w?.currency)}`);
      continue;
    }
    if (seenCurrencies.has(currency)) {
      anomalies.push(`wallets: dropped duplicate ${currency} wallet`);
      continue;
    }
    const cash = money4(w.cash);
    const startingCash = money4(w.startingCash);
    if (cash === null || startingCash === null) {
      anomalies.push(`wallets: dropped ${currency} wallet with invalid/negative money`);
      continue;
    }
    seenCurrencies.add(currency);
    wallets.push({ currency, cash, startingCash });
  }

  const holdings: TargetRows["holdings"] = [];
  for (const h of src.holdings ?? []) {
    const symbol = normalizeSymbol(h?.symbol);
    const avgPrice = money4(h?.avgPrice);
    if (!symbol || avgPrice === null || avgPrice === "0.0000"
      || !Number.isInteger(h?.quantity) || h.quantity <= 0) {
      anomalies.push(`holdings: dropped invalid holding ${JSON.stringify(h?.symbol)}`);
      continue;
    }
    holdings.push({ symbol, quantity: h.quantity, avgPrice });
  }

  const orders: TargetRows["orders"] = [];
  for (const o of src.orders ?? []) {
    const symbol = normalizeSymbol(o?.symbol);
    const price = money4(o?.price);
    const currency = typeof o?.currency === "string" ? o.currency.trim().toUpperCase() : "";
    if (!symbol || price === null || price === "0.0000"
      || (o?.side !== "buy" && o?.side !== "sell")
      || !Number.isInteger(o?.quantity) || o.quantity <= 0
      || (currency !== "INR" && currency !== "USD")
      || typeof o?.idempotencyKey !== "string" || !o.idempotencyKey) {
      anomalies.push(`orders: dropped invalid order ${JSON.stringify(o?.symbol)}`);
      continue;
    }
    orders.push({
      symbol, side: o.side, quantity: o.quantity, price,
      currency, idempotencyKey: o.idempotencyKey,
    });
  }

  const alerts: TargetRows["alerts"] = [];
  for (const a of src.alerts ?? []) {
    const symbol = normalizeSymbol(a?.symbol);
    const targetPrice = money4(a?.targetPrice);
    if (!symbol || targetPrice === null || targetPrice === "0.0000"
      || (a?.condition !== "above" && a?.condition !== "below")) {
      anomalies.push(`alerts: dropped invalid alert ${JSON.stringify(a?.symbol)}`);
      continue;
    }
    alerts.push({
      symbol, condition: a.condition, targetPrice,
      paperOrderQty: a.paperOrderQty ?? null,
      paperOrderSide: a.paperOrderSide ?? null,
    });
  }

  const providerNeedsReentry: string[] = [];
  if (src.providers?.alphavantageConfigured) providerNeedsReentry.push("alpha_vantage");
  if (src.providers?.finnhubConfigured) providerNeedsReentry.push("finnhub");

  const rows: TargetRows = {
    comparisonItems, watchlists, wallets, holdings, orders, alerts,
    providerSettings: {
      mode: "auto",
      alphaVantageNeedsReentry: Boolean(src.providers?.alphavantageConfigured),
      finnhubNeedsReentry: Boolean(src.providers?.finnhubConfigured),
    },
  };
  const report: MigrationReport = {
    counts: {
      comparisonItems: comparisonItems.length,
      watchlists: watchlists.length,
      watchlistItems: watchlists.reduce((n, w) => n + w.items.length, 0),
      wallets: wallets.length,
      holdings: holdings.length,
      orders: orders.length,
      alerts: alerts.length,
    },
    anomalies,
    providerNeedsReentry,
  };
  return { rows, report };
}

/** Minimal query executor (pg Pool/Client compatible shape). */
export type QueryExecutor = (
  text: string, params?: unknown[],
) => Promise<{ rows: Record<string, unknown>[] }>;

/**
 * Idempotent load for one owner. Every statement is an upsert / guarded insert,
 * so re-running with the same export is a no-op (wallets refresh cash to the
 * exported value). Wrapped in BEGIN/COMMIT; ROLLBACK on any error.
 * The owner user row must already exist (MIGRATION_OWNER_ID).
 */
export async function loadTargetRows(
  exec: QueryExecutor, ownerId: string, rows: TargetRows,
): Promise<void> {
  await exec("BEGIN");
  try {
    for (const item of rows.comparisonItems) {
      await exec(
        "INSERT INTO comparison_items(user_id,symbol) VALUES($1,$2) ON CONFLICT (user_id,symbol) DO NOTHING",
        [ownerId, item.symbol],
      );
    }
    for (const w of rows.watchlists) {
      // No UNIQUE(user_id,name) in schema: guard the insert, then resolve id.
      await exec(
        `INSERT INTO watchlists(user_id,name)
         SELECT $1,$2 WHERE NOT EXISTS
           (SELECT 1 FROM watchlists WHERE user_id=$1 AND name=$2)`,
        [ownerId, w.name],
      );
      const found = await exec(
        "SELECT id FROM watchlists WHERE user_id=$1 AND name=$2 ORDER BY created_at LIMIT 1",
        [ownerId, w.name],
      );
      const watchlistId = found.rows[0]?.id;
      if (typeof watchlistId !== "string") throw new Error(`watchlist not found after insert: ${w.name}`);
      for (const item of w.items) {
        await exec(
          "INSERT INTO watchlist_items(watchlist_id,user_id,symbol) VALUES($1,$2,$3) ON CONFLICT (watchlist_id,symbol) DO NOTHING",
          [watchlistId, ownerId, item.symbol],
        );
      }
    }
    for (const w of rows.wallets) {
      await exec(
        `INSERT INTO paper_wallets(user_id,currency,cash) VALUES($1,$2,$3)
         ON CONFLICT (user_id,currency) DO UPDATE SET cash=EXCLUDED.cash`,
        [ownerId, w.currency, w.cash],
      );
    }
    for (const h of rows.holdings) {
      await exec(
        `INSERT INTO paper_holdings(user_id,symbol,quantity,avg_price) VALUES($1,$2,$3,$4)
         ON CONFLICT (user_id,symbol) DO UPDATE
           SET quantity=EXCLUDED.quantity, avg_price=EXCLUDED.avg_price`,
        [ownerId, h.symbol, h.quantity, h.avgPrice],
      );
    }
    for (const o of rows.orders) {
      await exec(
        `INSERT INTO paper_orders(user_id,symbol,side,quantity,price,currency,idempotency_key)
         VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (user_id,idempotency_key) DO NOTHING`,
        [ownerId, o.symbol, o.side, o.quantity, o.price, o.currency, o.idempotencyKey],
      );
    }
    for (const a of rows.alerts) {
      await exec(
        `INSERT INTO price_alerts(user_id,symbol,condition,target_price,paper_order_qty,paper_order_side)
         SELECT $1,$2,$3,$4,$5,$6 WHERE NOT EXISTS
           (SELECT 1 FROM price_alerts WHERE user_id=$1 AND symbol=$2
              AND condition=$3 AND target_price=$4 AND status='active')`,
        [ownerId, a.symbol, a.condition, a.targetPrice, a.paperOrderQty, a.paperOrderSide],
      );
    }
    // Provider settings: NULL keys always — never import or overwrite a key.
    // DO NOTHING preserves any key the owner already re-entered in the target.
    await exec(
      `INSERT INTO provider_settings(user_id,mode,finnhub_key_encrypted,alpha_vantage_key_encrypted)
       VALUES($1,'auto',NULL,NULL) ON CONFLICT (user_id) DO NOTHING`,
      [ownerId],
    );
    await exec("COMMIT");
  } catch (err) {
    await exec("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

/* ---------------- Phase 5: parity verification ---------------- */

/** Snapshot of what actually landed in the target for one owner. */
export interface TargetSnapshot {
  comparisonSymbols: string[];
  watchlists: { name: string; items: string[] }[];
  wallets: { currency: string; cash: string }[];
  holdings: { symbol: string; quantity: number; avgPrice: string }[];
  orderIdempotencyKeys: string[];
  alerts: { symbol: string; condition: string; targetPrice: string }[];
  /** null when no provider_settings row exists. Booleans = key present (value never read). */
  providerKeysPresent: { finnhub: boolean; alphaVantage: boolean } | null;
}

export interface VerifyResult {
  ok: boolean;
  checks: { name: string; expected: string; actual: string; ok: boolean }[];
  mismatches: string[];
}

const moneyEq = (a: string, b: string) => Number(a).toFixed(4) === Number(b).toFixed(4);
const setEq = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");

/**
 * Pure parity check: expected rows (from transformExport) vs target snapshot.
 * Provider keys: needs-reentry means the target must NOT have been given a key
 * by migration; a key the owner re-entered afterwards is fine (reported, not
 * a mismatch). Counts/symbols/money must match exactly.
 */
export function verifyMigration(rows: TargetRows, actual: TargetSnapshot): VerifyResult {
  const checks: VerifyResult["checks"] = [];
  const add = (name: string, expected: string, actualV: string, ok: boolean) =>
    checks.push({ name, expected, actual: actualV, ok });

  add("comparison symbols",
    rows.comparisonItems.map((i) => i.symbol).join(","),
    actual.comparisonSymbols.join(","),
    setEq(rows.comparisonItems.map((i) => i.symbol), actual.comparisonSymbols));

  add("watchlist count", String(rows.watchlists.length), String(actual.watchlists.length),
    rows.watchlists.length === actual.watchlists.length);
  for (const w of rows.watchlists) {
    const found = actual.watchlists.find((x) => x.name === w.name);
    add(`watchlist "${w.name}" items`,
      w.items.map((i) => i.symbol).join(","),
      found ? found.items.join(",") : "(missing)",
      Boolean(found) && setEq(w.items.map((i) => i.symbol), found!.items));
  }

  for (const w of rows.wallets) {
    const found = actual.wallets.find((x) => x.currency === w.currency);
    add(`wallet ${w.currency} cash`, w.cash, found?.cash ?? "(missing)",
      Boolean(found) && moneyEq(w.cash, found!.cash));
  }

  add("holdings count", String(rows.holdings.length), String(actual.holdings.length),
    rows.holdings.length === actual.holdings.length);
  for (const h of rows.holdings) {
    const found = actual.holdings.find((x) => x.symbol === h.symbol);
    add(`holding ${h.symbol}`, `${h.quantity}@${h.avgPrice}`,
      found ? `${found.quantity}@${found.avgPrice}` : "(missing)",
      Boolean(found) && found!.quantity === h.quantity && moneyEq(h.avgPrice, found!.avgPrice));
  }

  add("order idempotency keys",
    rows.orders.map((o) => o.idempotencyKey).join(","),
    actual.orderIdempotencyKeys.join(","),
    setEq(rows.orders.map((o) => o.idempotencyKey), actual.orderIdempotencyKeys));

  add("alerts count", String(rows.alerts.length), String(actual.alerts.length),
    rows.alerts.length === actual.alerts.length);
  for (const a of rows.alerts) {
    const found = actual.alerts.find((x) =>
      x.symbol === a.symbol && x.condition === a.condition && moneyEq(x.targetPrice, a.targetPrice));
    add(`alert ${a.symbol} ${a.condition} ${a.targetPrice}`, "present",
      found ? "present" : "(missing)", Boolean(found));
  }

  // Provider settings row must exist; key presence only reported (re-entry ok).
  add("provider_settings row", "present",
    actual.providerKeysPresent ? "present" : "(missing)",
    actual.providerKeysPresent !== null);
  if (actual.providerKeysPresent) {
    add("provider keys (re-entry state)",
      `finnhub needs-reentry=${rows.providerSettings.finnhubNeedsReentry}, alpha_vantage needs-reentry=${rows.providerSettings.alphaVantageNeedsReentry}`,
      `finnhub key present=${actual.providerKeysPresent.finnhub}, alpha_vantage key present=${actual.providerKeysPresent.alphaVantage}`,
      true); // informational: migration never writes keys; owner re-entry is expected
  }

  const mismatches = checks.filter((c) => !c.ok)
    .map((c) => `${c.name}: expected ${c.expected}, actual ${c.actual}`);
  return { ok: mismatches.length === 0, checks, mismatches };
}

/** Read the target snapshot for one owner (counts/symbols only, never key values). */
export async function fetchTargetSnapshot(
  exec: QueryExecutor, ownerId: string,
): Promise<TargetSnapshot> {
  const comp = await exec(
    "SELECT symbol FROM comparison_items WHERE user_id=$1 ORDER BY symbol", [ownerId]);
  const wls = await exec(
    `SELECT w.name, coalesce(array_agg(i.symbol ORDER BY i.symbol)
       FILTER (WHERE i.symbol IS NOT NULL), '{}') AS items
     FROM watchlists w LEFT JOIN watchlist_items i ON i.watchlist_id=w.id
     WHERE w.user_id=$1 GROUP BY w.id, w.name ORDER BY w.name`, [ownerId]);
  const wallets = await exec(
    "SELECT currency, cash::text AS cash FROM paper_wallets WHERE user_id=$1", [ownerId]);
  const holdings = await exec(
    "SELECT symbol, quantity, avg_price::text AS avg_price FROM paper_holdings WHERE user_id=$1",
    [ownerId]);
  const orders = await exec(
    "SELECT idempotency_key FROM paper_orders WHERE user_id=$1", [ownerId]);
  const alerts = await exec(
    `SELECT symbol, condition, target_price::text AS target_price
     FROM price_alerts WHERE user_id=$1 AND status='active'`, [ownerId]);
  const provider = await exec(
    `SELECT finnhub_key_encrypted IS NOT NULL AS finnhub_present,
            alpha_vantage_key_encrypted IS NOT NULL AS alpha_present
     FROM provider_settings WHERE user_id=$1`, [ownerId]);
  return {
    comparisonSymbols: comp.rows.map((r) => String(r.symbol)),
    watchlists: wls.rows.map((r) => ({
      name: String(r.name),
      items: Array.isArray(r.items) ? r.items.map(String) : [],
    })),
    wallets: wallets.rows.map((r) => ({ currency: String(r.currency), cash: String(r.cash) })),
    holdings: holdings.rows.map((r) => ({
      symbol: String(r.symbol), quantity: Number(r.quantity), avgPrice: String(r.avg_price),
    })),
    orderIdempotencyKeys: orders.rows.map((r) => String(r.idempotency_key)),
    alerts: alerts.rows.map((r) => ({
      symbol: String(r.symbol), condition: String(r.condition),
      targetPrice: String(r.target_price),
    })),
    providerKeysPresent: provider.rows.length
      ? {
          finnhub: Boolean(provider.rows[0].finnhub_present),
          alphaVantage: Boolean(provider.rows[0].alpha_present),
        }
      : null,
  };
}
