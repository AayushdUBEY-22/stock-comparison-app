/**
 * Transactional outbox worker + alert evaluation.
 * Alert trigger writes state + outbox row atomically (store.triggerAlert);
 * this worker claims pending events (SKIP LOCKED on Postgres), executes the
 * optional paper order with idempotency key `alert:<alertId>` (exactly-once
 * effect even if the event is processed twice), retries with backoff and
 * dead-letters after maxAttempts.
 */
import { alertTriggered } from "@sca/domain";
import { createStore, type Store } from "./store.js";
import { getQuote } from "./market.js";

export const MAX_ATTEMPTS = 5;

export async function evaluateAlerts(
  store: Store,
  userId: string,
  priceOf: (symbol: string) => Promise<number>,
): Promise<number> {
  const alerts = await store.listAlerts(userId);
  let triggered = 0;
  for (const a of alerts) {
    if (a.status !== "active") continue;
    let price: number;
    try { price = await priceOf(a.symbol); } catch { continue; }
    if (alertTriggered(a.condition, a.targetPrice, price)) {
      if (await store.triggerAlert(userId, a.id, price)) triggered++;
    }
  }
  return triggered;
}

export async function processOutboxOnce(
  store: Store,
  priceOf: (symbol: string) => Promise<number> = async (s) => (await getQuote(s)).price,
): Promise<{ processed: number; failed: number }> {
  const events = await store.claimOutbox(20);
  let processed = 0, failed = 0;
  for (const e of events) {
    try {
      if (e.type === "alert.triggered" && e.userId) {
        const qty = e.payload.paperOrderQty as number | null;
        const side = e.payload.paperOrderSide as "buy" | "sell" | null;
        const symbol = e.payload.symbol as string;
        if (qty && side && symbol) {
          const price = await priceOf(symbol);
          await store.placeOrder(e.userId, {
            symbol, side, quantity: qty, price,
            idempotencyKey: `alert:${e.payload.alertId}`,
          });
        }
        await store.audit(e.userId, "alert.triggered.processed", { alertId: e.payload.alertId, symbol });
      }
      await store.completeOutbox(e.id);
      processed++;
    } catch {
      await store.failOutbox(e.id, MAX_ATTEMPTS);
      failed++;
    }
  }
  return { processed, failed };
}

const isMain = process.argv[1]?.endsWith("worker.js") || process.argv[1]?.endsWith("worker.ts");
if (isMain) {
  const store = createStore();
  const intervalMs = Number(process.env.WORKER_INTERVAL_MS ?? 30_000);
  console.log(JSON.stringify({ msg: "outbox worker started", store: store.kind, intervalMs }));
  const tick = async () => {
    try {
      await store.purgeSecurityData().catch(() => undefined);
      const r = await processOutboxOnce(store);
      if (r.processed || r.failed) console.log(JSON.stringify({ msg: "outbox tick", ...r }));
    } catch (err) {
      console.error(JSON.stringify({ msg: "outbox tick failed", error: String(err) }));
    }
  };
  void tick();
  setInterval(tick, intervalMs);
}
