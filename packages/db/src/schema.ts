/**
 * PostgreSQL schema (Drizzle). Every user-owned table carries user_id with
 * FK + cascade. Money is NUMERIC. The SQL in ../migrations is the source of
 * truth applied to Postgres; this file mirrors it for typed queries.
 */
import {
  pgTable, uuid, text, numeric, integer, boolean, timestamp, jsonb,
  uniqueIndex, index, check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull().default("user"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check("users_role_check", sql`${t.role} in ('owner','admin','user')`)]);

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  csrfTokenHash: text("csrf_token_hash"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expires_idx").on(t.expiresAt)]);

export const rateLimits = pgTable("rate_limits", {
  key: text("key").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  count: integer("count").notNull().default(0),
});

export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("password_reset_user_idx").on(t.userId)]);

export const comparisonItems = pgTable("comparison_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  symbol: text("symbol").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("comparison_items_user_symbol_uq").on(t.userId, t.symbol)]);

export const watchlists = pgTable("watchlists", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("watchlists_user_idx").on(t.userId)]);

export const watchlistItems = pgTable("watchlist_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  watchlistId: uuid("watchlist_id").notNull().references(() => watchlists.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  symbol: text("symbol").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("watchlist_items_list_symbol_uq").on(t.watchlistId, t.symbol)]);

export const snapshots = pgTable("snapshots", {
  id: uuid("id").primaryKey().defaultRandom(),
  symbol: text("symbol").notNull(),
  price: numeric("price", { precision: 18, scale: 4 }).notNull(),
  currency: text("currency").notNull(),
  source: text("source").notNull(),
  historyJson: jsonb("history_json").notNull().default(sql`'[]'::jsonb`),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("snapshots_symbol_fetched_idx").on(t.symbol, t.fetchedAt)]);

export const paperWallets = pgTable("paper_wallets", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  currency: text("currency").notNull(),
  cash: numeric("cash", { precision: 18, scale: 4 }).notNull(),
}, (t) => [
  uniqueIndex("paper_wallets_user_currency_uq").on(t.userId, t.currency),
  check("paper_wallets_cash_nonneg", sql`${t.cash} >= 0`),
  check("paper_wallets_currency_check", sql`${t.currency} in ('INR','USD')`),
]);

export const paperHoldings = pgTable("paper_holdings", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  symbol: text("symbol").notNull(),
  quantity: integer("quantity").notNull(),
  avgPrice: numeric("avg_price", { precision: 18, scale: 4 }).notNull(),
}, (t) => [
  uniqueIndex("paper_holdings_user_symbol_uq").on(t.userId, t.symbol),
  check("paper_holdings_qty_pos", sql`${t.quantity} > 0`),
]);

export const paperOrders = pgTable("paper_orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  symbol: text("symbol").notNull(),
  side: text("side").notNull(),
  quantity: integer("quantity").notNull(),
  price: numeric("price", { precision: 18, scale: 4 }).notNull(),
  currency: text("currency").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("paper_orders_user_idempotency_uq").on(t.userId, t.idempotencyKey),
  index("paper_orders_user_created_idx").on(t.userId, t.createdAt),
  check("paper_orders_side_check", sql`${t.side} in ('buy','sell')`),
  check("paper_orders_qty_pos", sql`${t.quantity} > 0`),
]);

export const priceAlerts = pgTable("price_alerts", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  symbol: text("symbol").notNull(),
  condition: text("condition").notNull(),
  targetPrice: numeric("target_price", { precision: 18, scale: 4 }).notNull(),
  paperOrderQty: integer("paper_order_qty"),
  paperOrderSide: text("paper_order_side"),
  status: text("status").notNull().default("active"),
  triggeredAt: timestamp("triggered_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("price_alerts_user_status_idx").on(t.userId, t.status),
  check("price_alerts_condition_check", sql`${t.condition} in ('above','below')`),
  check("price_alerts_status_check", sql`${t.status} in ('active','triggered','cancelled')`),
]);

/** Transactional outbox: written in the same TX as the state change. */
export const outboxEvents = pgTable("outbox_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
}, (t) => [
  index("outbox_events_status_next_idx").on(t.status, t.nextAttemptAt),
  check("outbox_events_status_check", sql`${t.status} in ('pending','processing','done','dead')`),
]);

export const providerSettings = pgTable("provider_settings", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  mode: text("mode").notNull().default("auto"),
  finnhubKeyEncrypted: text("finnhub_key_encrypted"),
  alphaVantageKeyEncrypted: text("alpha_vantage_key_encrypted"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
  ip: text("ip"),
  userAgentHash: text("user_agent_hash"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("audit_log_user_created_idx").on(t.userId, t.createdAt)]);

export const _unused = { boolean };
