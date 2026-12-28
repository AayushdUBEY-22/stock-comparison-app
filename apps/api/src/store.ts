/**
 * Repository layer. Two implementations of one interface:
 *  - InMemoryStore: local dev + tests, no DB required (data lost on restart).
 *  - PgStore: PostgreSQL via DATABASE_URL (production path).
 * Tenant isolation: every user-owned query is scoped by user_id.
 * Paper orders are atomic (PG transaction / in-memory mutex) and idempotent.
 * Alert triggering writes the outbox event in the same transaction.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";
import { applyBuy, applySell, currencyOf, type Holding } from "@sca/domain";

export type Role = "owner" | "admin" | "user";
export interface User { id: string; email: string; name: string; passwordHash: string; role: Role; }
export interface Watchlist { id: string; name: string; symbols: string[]; }
export interface Order {
  id: string; symbol: string; side: "buy" | "sell"; quantity: number;
  price: number; currency: string; idempotencyKey: string; createdAt: string;
}
export interface Alert {
  id: string; symbol: string; condition: "above" | "below"; targetPrice: number;
  paperOrderQty: number | null; paperOrderSide: "buy" | "sell" | null;
  status: "active" | "triggered" | "cancelled"; triggeredAt: string | null; createdAt: string;
}
export interface OutboxEvent {
  id: string; userId: string | null; type: string; payload: Record<string, unknown>;
  status: "pending" | "processing" | "done" | "dead"; attempts: number;
}
export interface Portfolio {
  wallets: { currency: string; cash: number }[];
  holdings: Holding[];
  orders: Order[];
}
export interface SessionInfo {
  id: string; userId: string; csrfTokenHash: string | null;
  createdAt: string; expiresAt: string; lastSeenAt: string;
}
export interface AuditEvent { userId: string | null; action: string; detail: Record<string, unknown>; createdAt: string; }
export const SESSION_IDLE_MS = 7 * 24 * 3600_000;
export const SESSION_ABSOLUTE_MS = 30 * 24 * 3600_000;
export const MAX_SESSIONS_PER_USER = 10;
/** Audit metadata allowlist — secrets can never reach audit_log/logs. */
const AUDIT_ALLOWLIST = new Set(["symbol","side","duplicate","mode","market","quantity","currency","count","reason","role","fromRole","toRole","alertId","ip","userAgentHash","class"]);
export function sanitizeAuditDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (!AUDIT_ALLOWLIST.has(k)) continue;
    if (typeof v === "string" && /(password|token|secret|api[_-]?key)/i.test(v)) continue;
    out[k] = typeof v === "string" ? v.slice(0, 200) : v;
  }
  return out;
}
export interface ProviderSettings {
  mode: string; finnhubKeyEncrypted: string | null; alphaVantageKeyEncrypted: string | null;
}

export class IdempotencyConflictError extends Error {
  constructor() { super("idempotency key reused with different payload"); }
}
export const VIRTUAL_FUNDS: Record<string, number> = { INR: 1_000_000, USD: 100_000 };
export const DEFAULT_COMPARISON = ["RELIANCE.NS", "TCS.NS", "INFY.NS", "HDFCBANK.NS"];

export interface Store {
  kind: "memory" | "postgres";
  createUser(email: string, name: string, passwordHash: string, role: Role): Promise<User>;
  getUserByEmail(email: string): Promise<User | null>;
  countUsers(): Promise<number>;
  updatePasswordHash(userId: string, passwordHash: string): Promise<void>;
  setUserRole(userId: string, role: Role): Promise<boolean>;
  createSession(userId: string, tokenHash: string, expiresAt: Date, csrfTokenHash?: string): Promise<string>;
  getUserBySession(tokenHash: string): Promise<User | null>;
  getSession(tokenHash: string): Promise<SessionInfo | null>;
  listSessions(userId: string): Promise<SessionInfo[]>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteSessionById(userId: string, sessionId: string): Promise<boolean>;
  deleteAllSessions(userId: string): Promise<number>;
  /** Fixed-window counter. PG: atomic upsert. Returns post-increment count. */
  rateLimitHit(key: string, windowSeconds: number): Promise<{ count: number; retryAfterSeconds: number }>;
  createPasswordReset(userId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  /** Atomically consume token, set password, revoke all sessions. Returns userId or null. */
  consumePasswordReset(tokenHash: string, newPasswordHash: string): Promise<string | null>;
  listAudit(userId?: string): Promise<AuditEvent[]>;
  /** Worker maintenance: expired sessions/resets/rate windows, audit >180d. */
  purgeSecurityData(): Promise<void>;
  ensureSeed(userId: string): Promise<void>;
  getComparison(userId: string): Promise<string[]>;
  addComparison(userId: string, symbol: string): Promise<string[]>;
  removeComparison(userId: string, symbol: string): Promise<string[]>;
  listWatchlists(userId: string): Promise<Watchlist[]>;
  createWatchlist(userId: string, name: string): Promise<Watchlist>;
  deleteWatchlist(userId: string, id: string): Promise<boolean>;
  renameWatchlist(userId: string, id: string, name: string): Promise<boolean>;
  addWatchlistItem(userId: string, watchlistId: string, symbol: string): Promise<boolean>;
  removeWatchlistItem(userId: string, watchlistId: string, symbol: string): Promise<boolean>;
  getPortfolio(userId: string): Promise<Portfolio>;
  placeOrder(userId: string, o: { symbol: string; side: "buy" | "sell"; quantity: number; price: number; idempotencyKey: string }): Promise<{ order: Order; duplicate: boolean }>;
  resetPortfolio(userId: string): Promise<void>;
  listAlerts(userId: string): Promise<Alert[]>;
  createAlert(userId: string, a: Omit<Alert, "id" | "status" | "triggeredAt" | "createdAt">): Promise<Alert>;
  deleteAlert(userId: string, id: string): Promise<boolean>;
  /** Atomically mark alert triggered + insert outbox event. Returns false if already handled. */
  triggerAlert(userId: string, alertId: string, price: number): Promise<boolean>;
  claimOutbox(limit: number): Promise<OutboxEvent[]>;
  completeOutbox(id: string): Promise<void>;
  failOutbox(id: string, maxAttempts: number): Promise<void>;
  getSettings(userId: string): Promise<ProviderSettings>;
  saveSettings(userId: string, s: ProviderSettings): Promise<void>;
  audit(userId: string | null, action: string, detail: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

/* ---------------- in-memory ---------------- */

interface MemUserData {
  comparison: string[]; watchlists: Watchlist[];
  wallets: Record<string, number>; holdings: Map<string, Holding>;
  orders: Order[]; alerts: Alert[]; settings: ProviderSettings; seeded: boolean;
}

export class InMemoryStore implements Store {
  kind = "memory" as const;
  private users = new Map<string, User>();
  private sessions = new Map<string, { id: string; userId: string; csrfTokenHash: string | null; createdAt: number; expiresAt: number; lastSeenAt: number }>();
  private rateWindows = new Map<string, { windowStart: number; count: number }>();
  private resets = new Map<string, { userId: string; expiresAt: number; used: boolean }>();
  private auditLog: AuditEvent[] = [];
  private data = new Map<string, MemUserData>();
  private outbox: (OutboxEvent & { nextAttemptAt: number })[] = [];
  private chain: Promise<unknown> = Promise.resolve();

  /** Serialises money/state mutations — the in-memory equivalent of a TX. */
  private mutex<T>(fn: () => T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
  private d(userId: string): MemUserData {
    let d = this.data.get(userId);
    if (!d) {
      d = {
        comparison: [], watchlists: [], wallets: { ...VIRTUAL_FUNDS },
        holdings: new Map(), orders: [], alerts: [],
        settings: { mode: "auto", finnhubKeyEncrypted: null, alphaVantageKeyEncrypted: null },
        seeded: false,
      };
      this.data.set(userId, d);
    }
    return d;
  }
  async createUser(email: string, name: string, passwordHash: string, role: Role) {
    if ([...this.users.values()].some((u) => u.email === email)) throw new Error("email already registered");
    const user: User = { id: randomUUID(), email, name, passwordHash, role };
    this.users.set(user.id, user);
    return user;
  }
  async getUserByEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email) ?? null;
  }
  async countUsers() { return this.users.size; }
  async updatePasswordHash(userId: string, passwordHash: string) {
    const u = this.users.get(userId); if (u) u.passwordHash = passwordHash;
  }
  async setUserRole(userId: string, role: Role) {
    const u = this.users.get(userId); if (!u) return false; u.role = role; return true;
  }
  async createSession(userId: string, tokenHash: string, expiresAt: Date, csrfTokenHash?: string) {
    const now = Date.now();
    const mine = [...this.sessions.entries()].filter(([, s]) => s.userId === userId && s.expiresAt > now)
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (mine.length >= MAX_SESSIONS_PER_USER) this.sessions.delete(mine.shift()![0]);
    const id = randomUUID();
    this.sessions.set(tokenHash, { id, userId, csrfTokenHash: csrfTokenHash ?? null, createdAt: now, expiresAt: expiresAt.getTime(), lastSeenAt: now });
    return id;
  }
  private liveSession(tokenHash: string) {
    const s = this.sessions.get(tokenHash);
    if (!s) return null;
    const now = Date.now();
    if (s.expiresAt <= now || now - s.lastSeenAt > SESSION_IDLE_MS) { this.sessions.delete(tokenHash); return null; }
    if (now - s.lastSeenAt > 3600_000) s.lastSeenAt = now; // touch at most hourly
    return s;
  }
  async getUserBySession(tokenHash: string) {
    const s = this.liveSession(tokenHash);
    return s ? this.users.get(s.userId) ?? null : null;
  }
  async getSession(tokenHash: string): Promise<SessionInfo | null> {
    const s = this.liveSession(tokenHash);
    return s ? { id: s.id, userId: s.userId, csrfTokenHash: s.csrfTokenHash, createdAt: new Date(s.createdAt).toISOString(), expiresAt: new Date(s.expiresAt).toISOString(), lastSeenAt: new Date(s.lastSeenAt).toISOString() } : null;
  }
  async listSessions(userId: string): Promise<SessionInfo[]> {
    return [...this.sessions.values()].filter((s) => s.userId === userId && s.expiresAt > Date.now())
      .map((s) => ({ id: s.id, userId: s.userId, csrfTokenHash: s.csrfTokenHash, createdAt: new Date(s.createdAt).toISOString(), expiresAt: new Date(s.expiresAt).toISOString(), lastSeenAt: new Date(s.lastSeenAt).toISOString() }));
  }
  async deleteSession(tokenHash: string) { this.sessions.delete(tokenHash); }
  async deleteSessionById(userId: string, sessionId: string) {
    for (const [k, s] of this.sessions) if (s.id === sessionId && s.userId === userId) { this.sessions.delete(k); return true; }
    return false;
  }
  async deleteAllSessions(userId: string) {
    let n = 0;
    for (const [k, s] of this.sessions) if (s.userId === userId) { this.sessions.delete(k); n++; }
    return n;
  }
  async rateLimitHit(key: string, windowSeconds: number) {
    const now = Date.now(); const wms = windowSeconds * 1000;
    const windowStart = Math.floor(now / wms) * wms;
    const id = `${key}:${windowStart}`;
    const cur = this.rateWindows.get(id) ?? { windowStart, count: 0 };
    cur.count += 1; this.rateWindows.set(id, cur);
    return { count: cur.count, retryAfterSeconds: Math.max(1, Math.ceil((windowStart + wms - now) / 1000)) };
  }
  async createPasswordReset(userId: string, tokenHash: string, expiresAt: Date) {
    for (const r of this.resets.values()) if (r.userId === userId) r.used = true;
    this.resets.set(tokenHash, { userId, expiresAt: expiresAt.getTime(), used: false });
  }
  async consumePasswordReset(tokenHash: string, newPasswordHash: string) {
    const r = this.resets.get(tokenHash);
    if (!r || r.used || r.expiresAt <= Date.now()) return null;
    r.used = true;
    await this.updatePasswordHash(r.userId, newPasswordHash);
    await this.deleteAllSessions(r.userId);
    return r.userId;
  }
  async listAudit(userId?: string) {
    return this.auditLog.filter((e) => !userId || e.userId === userId).map((e) => ({ ...e }));
  }
  async purgeSecurityData() {
    const now = Date.now();
    for (const [k, s] of this.sessions) if (s.expiresAt <= now || now - s.lastSeenAt > SESSION_IDLE_MS) this.sessions.delete(k);
    for (const [k, r] of this.resets) if (r.expiresAt <= now) this.resets.delete(k);
    for (const [k, w] of this.rateWindows) if (now - w.windowStart > 24 * 3600_000) this.rateWindows.delete(k);
    this.auditLog = this.auditLog.filter((e) => now - Date.parse(e.createdAt) < 180 * 24 * 3600_000);
  }
  async ensureSeed(userId: string) {
    const d = this.d(userId);
    if (!d.seeded) { d.comparison = [...DEFAULT_COMPARISON]; d.seeded = true; }
  }
  async getComparison(userId: string) { return [...this.d(userId).comparison]; }
  async addComparison(userId: string, symbol: string) {
    const d = this.d(userId);
    if (!d.comparison.includes(symbol)) {
      if (d.comparison.length >= 10) throw new Error("comparison limit is 10 stocks");
      d.comparison.push(symbol);
    }
    return [...d.comparison];
  }
  async removeComparison(userId: string, symbol: string) {
    const d = this.d(userId);
    d.comparison = d.comparison.filter((s) => s !== symbol);
    return [...d.comparison];
  }
  async listWatchlists(userId: string) {
    return this.d(userId).watchlists.map((w) => ({ ...w, symbols: [...w.symbols] }));
  }
  async createWatchlist(userId: string, name: string) {
    const d = this.d(userId);
    if (d.watchlists.length >= 10) throw new Error("watchlist limit is 10");
    const w: Watchlist = { id: randomUUID(), name, symbols: [] };
    d.watchlists.push(w);
    return { ...w };
  }
  async deleteWatchlist(userId: string, id: string) {
    const d = this.d(userId);
    const before = d.watchlists.length;
    d.watchlists = d.watchlists.filter((w) => w.id !== id);
    return d.watchlists.length < before;
  }
  async renameWatchlist(userId: string, id: string, name: string) {
    const w = this.d(userId).watchlists.find((x) => x.id === id);
    if (!w) return false;
    w.name = name;
    return true;
  }
  async addWatchlistItem(userId: string, watchlistId: string, symbol: string) {
    const w = this.d(userId).watchlists.find((x) => x.id === watchlistId);
    if (!w) return false;
    if (!w.symbols.includes(symbol)) {
      if (w.symbols.length >= 50) throw new Error("watchlist item limit is 50");
      w.symbols.push(symbol);
    }
    return true;
  }
  async removeWatchlistItem(userId: string, watchlistId: string, symbol: string) {
    const w = this.d(userId).watchlists.find((x) => x.id === watchlistId);
    if (!w) return false;
    w.symbols = w.symbols.filter((s) => s !== symbol);
    return true;
  }
  async getPortfolio(userId: string): Promise<Portfolio> {
    const d = this.d(userId);
    return {
      wallets: Object.entries(d.wallets).map(([currency, cash]) => ({ currency, cash })),
      holdings: [...d.holdings.values()].map((h) => ({ ...h })),
      orders: [...d.orders].reverse(),
    };
  }
  placeOrder(userId: string, o: { symbol: string; side: "buy" | "sell"; quantity: number; price: number; idempotencyKey: string }) {
    return this.mutex(() => {
      const d = this.d(userId);
      const existing = d.orders.find((x) => x.idempotencyKey === o.idempotencyKey);
      if (existing) {
        if (existing.symbol !== o.symbol || existing.side !== o.side || existing.quantity !== o.quantity) throw new IdempotencyConflictError();
        return { order: existing, duplicate: true };
      }
      const currency = currencyOf(o.symbol);
      const cost = o.quantity * o.price;
      if (o.side === "buy") {
        if ((d.wallets[currency] ?? 0) < cost) throw new Error("insufficient virtual funds");
        d.wallets[currency] -= cost;
        d.holdings.set(o.symbol, applyBuy(d.holdings.get(o.symbol) ?? null, o.symbol, o.quantity, o.price));
      } else {
        const h = d.holdings.get(o.symbol);
        if (!h) throw new Error("insufficient holdings");
        const { holding } = applySell(h, o.quantity, o.price);
        if (holding) d.holdings.set(o.symbol, holding); else d.holdings.delete(o.symbol);
        d.wallets[currency] = (d.wallets[currency] ?? 0) + cost;
      }
      const order: Order = { id: randomUUID(), ...o, currency, createdAt: new Date().toISOString() };
      d.orders.push(order);
      this.auditLog.push({ userId, action: "paper.order", detail: sanitizeAuditDetail({ symbol: o.symbol, side: o.side, quantity: o.quantity, currency }), createdAt: order.createdAt });
      return { order, duplicate: false };
    });
  }
  async resetPortfolio(userId: string) {
    return this.mutex(() => {
      const d = this.d(userId);
      d.wallets = { ...VIRTUAL_FUNDS }; d.holdings.clear(); d.orders = [];
      this.auditLog.push({ userId, action: "paper.reset", detail: {}, createdAt: new Date().toISOString() });
    });
  }
  async listAlerts(userId: string) { return this.d(userId).alerts.map((a) => ({ ...a })); }
  async createAlert(userId: string, a: Omit<Alert, "id" | "status" | "triggeredAt" | "createdAt">) {
    const alert: Alert = { ...a, id: randomUUID(), status: "active", triggeredAt: null, createdAt: new Date().toISOString() };
    this.d(userId).alerts.push(alert);
    return { ...alert };
  }
  async deleteAlert(userId: string, id: string) {
    const d = this.d(userId);
    const a = d.alerts.find((x) => x.id === id);
    if (!a) return false;
    a.status = "cancelled";
    return true;
  }
  triggerAlert(userId: string, alertId: string, price: number) {
    return this.mutex(() => {
      const a = this.d(userId).alerts.find((x) => x.id === alertId);
      if (!a || a.status !== "active") return false;
      a.status = "triggered";
      a.triggeredAt = new Date().toISOString();
      // Transactional outbox: state change + event in the same atomic step.
      this.outbox.push({
        id: randomUUID(), userId, type: "alert.triggered",
        payload: { alertId: a.id, symbol: a.symbol, price, paperOrderQty: a.paperOrderQty, paperOrderSide: a.paperOrderSide },
        status: "pending", attempts: 0, nextAttemptAt: Date.now(),
      });
      return true;
    });
  }
  async claimOutbox(limit: number) {
    return this.mutex(() => {
      const due = this.outbox
        .filter((e) => e.status === "pending" && e.nextAttemptAt <= Date.now())
        .slice(0, limit);
      for (const e of due) e.status = "processing";
      return due.map(({ nextAttemptAt: _n, ...e }) => ({ ...e }));
    });
  }
  async completeOutbox(id: string) {
    const e = this.outbox.find((x) => x.id === id);
    if (e) e.status = "done";
  }
  async failOutbox(id: string, maxAttempts: number) {
    const e = this.outbox.find((x) => x.id === id);
    if (!e) return;
    e.attempts += 1;
    if (e.attempts >= maxAttempts) e.status = "dead";
    else { e.status = "pending"; e.nextAttemptAt = Date.now() + Math.min(60_000, 1000 * 2 ** e.attempts); }
  }
  async getSettings(userId: string) { return { ...this.d(userId).settings }; }
  async saveSettings(userId: string, s: ProviderSettings) { this.d(userId).settings = { ...s }; }
  async audit(userId: string | null, action: string, detail: Record<string, unknown>) {
    this.auditLog.push({ userId, action, detail: sanitizeAuditDetail(detail), createdAt: new Date().toISOString() });
  }
  async close() { /* nothing */ }
}

/* ---------------- postgres ---------------- */

export class PgStore implements Store {
  kind = "postgres" as const;
  private pool: pg.Pool;
  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 10 });
  }
  private async q<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) {
    return this.pool.query<T>(sql, params as never[]);
  }
  /** Apply packages/db/migrations/*.sql in order. All statements are
   * IF NOT EXISTS / additive, so re-running on every boot is a no-op.
   * Used on hosts without compose initdb (Phase 6 staging); gated by
   * RUN_MIGRATIONS_ON_BOOT=1 in index.ts. Returns applied file names. */
  async initSchema(): Promise<string[]> {
    const candidates = [
      process.env.MIGRATIONS_DIR,
      join(process.cwd(), "packages/db/migrations"),
      join(process.cwd(), "../../packages/db/migrations"),
      resolve(new URL(".", import.meta.url).pathname, "../../../packages/db/migrations"),
    ].filter(Boolean) as string[];
    const dir = candidates.map((c) => resolve(c)).find((c) => existsSync(c));
    if (!dir) throw new Error(`migrations dir not found (looked in: ${candidates.join(", ")})`);
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) await this.pool.query(readFileSync(join(dir, f), "utf8"));
    return files;
  }
  async createUser(email: string, name: string, passwordHash: string, role: Role) {
    const r = await this.q("INSERT INTO users(email,name,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,email,name,password_hash,role", [email, name, passwordHash, role]);
    const u = r.rows[0];
    return { id: u.id, email: u.email, name: u.name, passwordHash: u.password_hash, role: u.role } as User;
  }
  async getUserByEmail(email: string) {
    const r = await this.q("SELECT * FROM users WHERE email=$1", [email]);
    const u = r.rows[0];
    return u ? ({ id: u.id, email: u.email, name: u.name, passwordHash: u.password_hash, role: u.role } as User) : null;
  }
  async countUsers() {
    const r = await this.q("SELECT count(*)::int AS n FROM users");
    return r.rows[0].n as number;
  }
  async updatePasswordHash(userId: string, passwordHash: string) {
    await this.q("UPDATE users SET password_hash=$2 WHERE id=$1", [userId, passwordHash]);
  }
  async setUserRole(userId: string, role: Role) {
    const r = await this.q("UPDATE users SET role=$2 WHERE id=$1", [userId, role]);
    return (r.rowCount ?? 0) > 0;
  }
  async createSession(userId: string, tokenHash: string, expiresAt: Date, csrfTokenHash?: string) {
    // Cap active sessions: revoke oldest beyond MAX-1 before inserting.
    await this.q(
      `DELETE FROM sessions WHERE id IN (
         SELECT id FROM sessions WHERE user_id=$1 AND expires_at>now()
         ORDER BY created_at DESC OFFSET $2)`, [userId, MAX_SESSIONS_PER_USER - 1]);
    const r = await this.q(
      "INSERT INTO sessions(user_id,token_hash,expires_at,csrf_token_hash,last_seen_at) VALUES($1,$2,$3,$4,now()) RETURNING id",
      [userId, tokenHash, expiresAt, csrfTokenHash ?? null]);
    return r.rows[0].id as string;
  }
  async getUserBySession(tokenHash: string) {
    const r = await this.q(
      `SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.token_hash=$1 AND s.expires_at>now()
         AND s.last_seen_at > now() - ($2 || ' milliseconds')::interval`,
      [tokenHash, String(SESSION_IDLE_MS)],
    );
    const u = r.rows[0];
    if (!u) return null;
    // Sliding idle window, touched at most hourly.
    await this.q("UPDATE sessions SET last_seen_at=now() WHERE token_hash=$1 AND last_seen_at < now() - interval '1 hour'", [tokenHash]).catch(() => undefined);
    return { id: u.id, email: u.email, name: u.name, passwordHash: u.password_hash, role: u.role } as User;
  }
  private mapSession(x: Record<string, unknown>): SessionInfo {
    return {
      id: x.id as string, userId: x.user_id as string,
      csrfTokenHash: (x.csrf_token_hash as string | null) ?? null,
      createdAt: new Date(x.created_at as string).toISOString(),
      expiresAt: new Date(x.expires_at as string).toISOString(),
      lastSeenAt: new Date((x.last_seen_at ?? x.created_at) as string).toISOString(),
    };
  }
  async getSession(tokenHash: string) {
    const r = await this.q(
      `SELECT * FROM sessions WHERE token_hash=$1 AND expires_at>now()
        AND last_seen_at > now() - ($2 || ' milliseconds')::interval`,
      [tokenHash, String(SESSION_IDLE_MS)]);
    return r.rows[0] ? this.mapSession(r.rows[0]) : null;
  }
  async listSessions(userId: string) {
    const r = await this.q("SELECT * FROM sessions WHERE user_id=$1 AND expires_at>now() ORDER BY created_at DESC", [userId]);
    return r.rows.map((x) => this.mapSession(x));
  }
  async deleteSession(tokenHash: string) { await this.q("DELETE FROM sessions WHERE token_hash=$1", [tokenHash]); }
  async deleteSessionById(userId: string, sessionId: string) {
    const r = await this.q("DELETE FROM sessions WHERE user_id=$1 AND id=$2", [userId, sessionId]);
    return (r.rowCount ?? 0) > 0;
  }
  async deleteAllSessions(userId: string) {
    const r = await this.q("DELETE FROM sessions WHERE user_id=$1", [userId]);
    return r.rowCount ?? 0;
  }
  async rateLimitHit(key: string, windowSeconds: number) {
    // Atomic fixed-window counter (PostgreSQL-backed; no Redis needed).
    const r = await this.q(
      `INSERT INTO rate_limits(key, window_start, count)
       VALUES($1, to_timestamp(floor(extract(epoch from now()) / $2) * $2), 1)
       ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
       RETURNING count, extract(epoch from (window_start + ($2 || ' seconds')::interval - now())) AS retry`,
      [key, windowSeconds]);
    return { count: r.rows[0].count as number, retryAfterSeconds: Math.max(1, Math.ceil(Number(r.rows[0].retry))) };
  }
  async createPasswordReset(userId: string, tokenHash: string, expiresAt: Date) {
    await this.q("UPDATE password_reset_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL", [userId]);
    await this.q("INSERT INTO password_reset_tokens(user_id,token_hash,expires_at) VALUES($1,$2,$3)", [userId, tokenHash, expiresAt]);
  }
  async consumePasswordReset(tokenHash: string, newPasswordHash: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query(
        `UPDATE password_reset_tokens SET used_at=now()
         WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING user_id`, [tokenHash]);
      if (!r.rows.length) { await client.query("ROLLBACK"); return null; }
      const userId = r.rows[0].user_id as string;
      await client.query("UPDATE users SET password_hash=$2 WHERE id=$1", [userId, newPasswordHash]);
      await client.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
      await client.query("UPDATE password_reset_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL", [userId]);
      await client.query("COMMIT");
      return userId;
    } catch (err) { await client.query("ROLLBACK").catch(() => undefined); throw err; }
    finally { client.release(); }
  }
  async listAudit(userId?: string) {
    const r = userId
      ? await this.q("SELECT * FROM audit_log WHERE user_id=$1 ORDER BY created_at", [userId])
      : await this.q("SELECT * FROM audit_log ORDER BY created_at");
    return r.rows.map((x) => ({ userId: x.user_id, action: x.action, detail: x.detail ?? {}, createdAt: new Date(x.created_at).toISOString() }));
  }
  async purgeSecurityData() {
    await this.q("DELETE FROM sessions WHERE expires_at<=now() OR last_seen_at <= now() - ($1 || ' milliseconds')::interval", [String(SESSION_IDLE_MS)]).catch(() => undefined);
    await this.q("DELETE FROM password_reset_tokens WHERE expires_at<=now()").catch(() => undefined);
    await this.q("DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'").catch(() => undefined);
    await this.q("DELETE FROM audit_log WHERE created_at < now() - interval '180 days'").catch(() => undefined);
  }
  async ensureSeed(userId: string) {
    const c = await this.q("SELECT count(*)::int AS n FROM comparison_items WHERE user_id=$1", [userId]);
    if (c.rows[0].n === 0) {
      for (const s of DEFAULT_COMPARISON) {
        await this.q("INSERT INTO comparison_items(user_id,symbol) VALUES($1,$2) ON CONFLICT DO NOTHING", [userId, s]);
      }
    }
    for (const [currency, cash] of Object.entries(VIRTUAL_FUNDS)) {
      await this.q("INSERT INTO paper_wallets(user_id,currency,cash) VALUES($1,$2,$3) ON CONFLICT (user_id,currency) DO NOTHING", [userId, currency, cash]);
    }
  }
  async getComparison(userId: string) {
    const r = await this.q("SELECT symbol FROM comparison_items WHERE user_id=$1 ORDER BY created_at", [userId]);
    return r.rows.map((x) => x.symbol as string);
  }
  async addComparison(userId: string, symbol: string) {
    const cur = await this.getComparison(userId);
    if (!cur.includes(symbol) && cur.length >= 10) throw new Error("comparison limit is 10 stocks");
    await this.q("INSERT INTO comparison_items(user_id,symbol) VALUES($1,$2) ON CONFLICT DO NOTHING", [userId, symbol]);
    return this.getComparison(userId);
  }
  async removeComparison(userId: string, symbol: string) {
    await this.q("DELETE FROM comparison_items WHERE user_id=$1 AND symbol=$2", [userId, symbol]);
    return this.getComparison(userId);
  }
  async listWatchlists(userId: string): Promise<Watchlist[]> {
    const r = await this.q(
      `SELECT w.id, w.name, coalesce(array_agg(i.symbol ORDER BY i.created_at) FILTER (WHERE i.symbol IS NOT NULL), '{}') AS symbols
       FROM watchlists w LEFT JOIN watchlist_items i ON i.watchlist_id=w.id
       WHERE w.user_id=$1 GROUP BY w.id ORDER BY w.created_at`, [userId]);
    return r.rows.map((x) => ({ id: x.id, name: x.name, symbols: x.symbols }));
  }
  async createWatchlist(userId: string, name: string) {
    const c = await this.q("SELECT count(*)::int AS n FROM watchlists WHERE user_id=$1", [userId]);
    if (c.rows[0].n >= 10) throw new Error("watchlist limit is 10");
    const r = await this.q("INSERT INTO watchlists(user_id,name) VALUES($1,$2) RETURNING id,name", [userId, name]);
    return { id: r.rows[0].id, name: r.rows[0].name, symbols: [] };
  }
  async deleteWatchlist(userId: string, id: string) {
    const r = await this.q("DELETE FROM watchlists WHERE user_id=$1 AND id=$2", [userId, id]);
    return (r.rowCount ?? 0) > 0;
  }
  async renameWatchlist(userId: string, id: string, name: string) {
    const r = await this.q("UPDATE watchlists SET name=$3 WHERE user_id=$1 AND id=$2", [userId, id, name]);
    return (r.rowCount ?? 0) > 0;
  }
  async addWatchlistItem(userId: string, watchlistId: string, symbol: string) {
    const r = await this.q(
      `INSERT INTO watchlist_items(watchlist_id,user_id,symbol)
       SELECT id,$1,$3 FROM watchlists WHERE id=$2 AND user_id=$1
       ON CONFLICT (watchlist_id,symbol) DO NOTHING RETURNING id`,
      [userId, watchlistId, symbol]);
    if (r.rows.length) return true;
    const exists = await this.q("SELECT 1 FROM watchlists WHERE id=$1 AND user_id=$2", [watchlistId, userId]);
    return exists.rows.length > 0; // already-present item also counts as success
  }
  async removeWatchlistItem(userId: string, watchlistId: string, symbol: string) {
    const r = await this.q("DELETE FROM watchlist_items WHERE user_id=$1 AND watchlist_id=$2 AND symbol=$3", [userId, watchlistId, symbol]);
    return (r.rowCount ?? 0) > 0;
  }
  async getPortfolio(userId: string): Promise<Portfolio> {
    await this.ensureSeed(userId);
    const w = await this.q("SELECT currency, cash::float8 AS cash FROM paper_wallets WHERE user_id=$1 ORDER BY currency", [userId]);
    const h = await this.q("SELECT symbol, quantity, avg_price::float8 AS avg_price FROM paper_holdings WHERE user_id=$1 ORDER BY symbol", [userId]);
    const o = await this.q("SELECT * FROM paper_orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100", [userId]);
    return {
      wallets: w.rows.map((x) => ({ currency: x.currency, cash: x.cash })),
      holdings: h.rows.map((x) => ({ symbol: x.symbol, quantity: x.quantity, avgPrice: x.avg_price })),
      orders: o.rows.map((x) => ({
        id: x.id, symbol: x.symbol, side: x.side, quantity: x.quantity,
        price: Number(x.price), currency: x.currency, idempotencyKey: x.idempotency_key,
        createdAt: new Date(x.created_at).toISOString(),
      })),
    };
  }
  async placeOrder(userId: string, o: { symbol: string; side: "buy" | "sell"; quantity: number; price: number; idempotencyKey: string }) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query("SELECT * FROM paper_orders WHERE user_id=$1 AND idempotency_key=$2", [userId, o.idempotencyKey]);
      if (existing.rows.length) {
        const x = existing.rows[0];
        if (x.symbol !== o.symbol || x.side !== o.side || x.quantity !== o.quantity) {
          await client.query("ROLLBACK");
          throw new IdempotencyConflictError();
        }
        await client.query("COMMIT");
        return { duplicate: true, order: { id: x.id, symbol: x.symbol, side: x.side, quantity: x.quantity, price: Number(x.price), currency: x.currency, idempotencyKey: x.idempotency_key, createdAt: new Date(x.created_at).toISOString() } as Order };
      }
      const currency = currencyOf(o.symbol);
      const cost = o.quantity * o.price;
      await client.query("INSERT INTO paper_wallets(user_id,currency,cash) VALUES($1,$2,$3) ON CONFLICT (user_id,currency) DO NOTHING",
        [userId, currency, VIRTUAL_FUNDS[currency] ?? 0]);
      const wallet = await client.query("SELECT cash::float8 AS cash FROM paper_wallets WHERE user_id=$1 AND currency=$2 FOR UPDATE", [userId, currency]);
      const cash = wallet.rows[0].cash as number;
      const holdingRow = await client.query("SELECT quantity, avg_price::float8 AS avg_price FROM paper_holdings WHERE user_id=$1 AND symbol=$2 FOR UPDATE", [userId, o.symbol]);
      const holding: Holding | null = holdingRow.rows.length
        ? { symbol: o.symbol, quantity: holdingRow.rows[0].quantity, avgPrice: holdingRow.rows[0].avg_price }
        : null;
      if (o.side === "buy") {
        if (cash < cost) throw new Error("insufficient virtual funds");
        const next = applyBuy(holding, o.symbol, o.quantity, o.price);
        await client.query("UPDATE paper_wallets SET cash=cash-$3 WHERE user_id=$1 AND currency=$2", [userId, currency, cost]);
        await client.query(
          `INSERT INTO paper_holdings(user_id,symbol,quantity,avg_price) VALUES($1,$2,$3,$4)
           ON CONFLICT (user_id,symbol) DO UPDATE SET quantity=$3, avg_price=$4`,
          [userId, o.symbol, next.quantity, next.avgPrice]);
      } else {
        if (!holding) throw new Error("insufficient holdings");
        const { holding: next } = applySell(holding, o.quantity, o.price);
        await client.query("UPDATE paper_wallets SET cash=cash+$3 WHERE user_id=$1 AND currency=$2", [userId, currency, cost]);
        if (next) await client.query("UPDATE paper_holdings SET quantity=$3 WHERE user_id=$1 AND symbol=$2", [userId, o.symbol, next.quantity]);
        else await client.query("DELETE FROM paper_holdings WHERE user_id=$1 AND symbol=$2", [userId, o.symbol]);
      }
      const ins = await client.query(
        "INSERT INTO paper_orders(user_id,symbol,side,quantity,price,currency,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id, created_at",
        [userId, o.symbol, o.side, o.quantity, o.price, currency, o.idempotencyKey]);
      // Financial audit in the SAME transaction as wallet/holding/order.
      await client.query("INSERT INTO audit_log(user_id,action,detail) VALUES($1,'paper.order',$2)",
        [userId, JSON.stringify(sanitizeAuditDetail({ symbol: o.symbol, side: o.side, quantity: o.quantity, currency }))]);
      await client.query("COMMIT");
      return {
        duplicate: false,
        order: { id: ins.rows[0].id, ...o, currency, createdAt: new Date(ins.rows[0].created_at).toISOString() } as Order,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
  async resetPortfolio(userId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM paper_holdings WHERE user_id=$1", [userId]);
      await client.query("DELETE FROM paper_orders WHERE user_id=$1", [userId]);
      for (const [currency, cash] of Object.entries(VIRTUAL_FUNDS)) {
        await client.query(
          `INSERT INTO paper_wallets(user_id,currency,cash) VALUES($1,$2,$3)
           ON CONFLICT (user_id,currency) DO UPDATE SET cash=$3`, [userId, currency, cash]);
      }
      await client.query("INSERT INTO audit_log(user_id,action,detail) VALUES($1,'paper.reset','{}')", [userId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally { client.release(); }
  }
  private mapAlert(x: Record<string, unknown>): Alert {
    return {
      id: x.id as string, symbol: x.symbol as string, condition: x.condition as Alert["condition"],
      targetPrice: Number(x.target_price), paperOrderQty: (x.paper_order_qty as number | null) ?? null,
      paperOrderSide: (x.paper_order_side as Alert["paperOrderSide"]) ?? null,
      status: x.status as Alert["status"],
      triggeredAt: x.triggered_at ? new Date(x.triggered_at as string).toISOString() : null,
      createdAt: new Date(x.created_at as string).toISOString(),
    };
  }
  async listAlerts(userId: string) {
    const r = await this.q("SELECT * FROM price_alerts WHERE user_id=$1 ORDER BY created_at DESC", [userId]);
    return r.rows.map((x) => this.mapAlert(x));
  }
  async createAlert(userId: string, a: Omit<Alert, "id" | "status" | "triggeredAt" | "createdAt">) {
    const r = await this.q(
      `INSERT INTO price_alerts(user_id,symbol,condition,target_price,paper_order_qty,paper_order_side)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
      [userId, a.symbol, a.condition, a.targetPrice, a.paperOrderQty, a.paperOrderSide]);
    return this.mapAlert(r.rows[0]);
  }
  async deleteAlert(userId: string, id: string) {
    const r = await this.q("UPDATE price_alerts SET status='cancelled' WHERE user_id=$1 AND id=$2 AND status='active'", [userId, id]);
    return (r.rowCount ?? 0) > 0;
  }
  async triggerAlert(userId: string, alertId: string, price: number) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const upd = await client.query(
        `UPDATE price_alerts SET status='triggered', triggered_at=now()
         WHERE id=$1 AND user_id=$2 AND status='active'
         RETURNING symbol, paper_order_qty, paper_order_side`,
        [alertId, userId]);
      if (!upd.rows.length) { await client.query("ROLLBACK"); return false; }
      const a = upd.rows[0];
      // Transactional outbox: same TX as the alert state change.
      await client.query(
        "INSERT INTO outbox_events(user_id,type,payload) VALUES($1,'alert.triggered',$2)",
        [userId, JSON.stringify({ alertId, symbol: a.symbol, price, paperOrderQty: a.paper_order_qty, paperOrderSide: a.paper_order_side })]);
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally { client.release(); }
  }
  async claimOutbox(limit: number): Promise<OutboxEvent[]> {
    const r = await this.q(
      `UPDATE outbox_events SET status='processing', locked_at=now()
       WHERE id IN (SELECT id FROM outbox_events
                    WHERE status='pending' AND next_attempt_at<=now()
                    ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id, user_id, type, payload, status, attempts`, [limit]);
    return r.rows.map((x) => ({ id: x.id, userId: x.user_id, type: x.type, payload: x.payload, status: x.status, attempts: x.attempts }));
  }
  async completeOutbox(id: string) {
    await this.q("UPDATE outbox_events SET status='done', processed_at=now() WHERE id=$1", [id]);
  }
  async failOutbox(id: string, maxAttempts: number) {
    await this.q(
      `UPDATE outbox_events
       SET attempts=attempts+1,
           status=CASE WHEN attempts+1>=$2 THEN 'dead' ELSE 'pending' END,
           next_attempt_at=now() + (least(60, power(2, attempts+1)) || ' seconds')::interval
       WHERE id=$1`, [id, maxAttempts]);
  }
  async getSettings(userId: string): Promise<ProviderSettings> {
    const r = await this.q("SELECT * FROM provider_settings WHERE user_id=$1", [userId]);
    const x = r.rows[0];
    return x
      ? { mode: x.mode, finnhubKeyEncrypted: x.finnhub_key_encrypted, alphaVantageKeyEncrypted: x.alpha_vantage_key_encrypted }
      : { mode: "auto", finnhubKeyEncrypted: null, alphaVantageKeyEncrypted: null };
  }
  async saveSettings(userId: string, s: ProviderSettings) {
    await this.q(
      `INSERT INTO provider_settings(user_id,mode,finnhub_key_encrypted,alpha_vantage_key_encrypted,updated_at)
       VALUES($1,$2,$3,$4,now())
       ON CONFLICT (user_id) DO UPDATE SET mode=$2, finnhub_key_encrypted=$3, alpha_vantage_key_encrypted=$4, updated_at=now()`,
      [userId, s.mode, s.finnhubKeyEncrypted, s.alphaVantageKeyEncrypted]);
  }
  async audit(userId: string | null, action: string, detail: Record<string, unknown>) {
    const { ip, userAgentHash, ...rest } = sanitizeAuditDetail(detail) as Record<string, unknown> & { ip?: string; userAgentHash?: string };
    await this.q("INSERT INTO audit_log(user_id,action,detail,ip,user_agent_hash) VALUES($1,$2,$3,$4,$5)",
      [userId, action, JSON.stringify(rest), ip ?? null, userAgentHash ?? null]).catch(() => undefined);
  }
  async close() { await this.pool.end(); }
}

export function createStore(): Store {
  const url = process.env.DATABASE_URL;
  return url ? new PgStore(url) : new InMemoryStore();
}
