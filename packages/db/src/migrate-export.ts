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
