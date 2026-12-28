import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import { z } from "zod";
import {
  basketPlan, coachNudges, holdingPnl, marketOf, rsi, sipProjection,
  bollinger, ema, macd, sma,
} from "@sca/domain";
import { IdempotencyConflictError, SESSION_ABSOLUTE_MS, type Store, type User } from "./store.js";
import { CATALOG, getQuote, searchStocks, type ProviderKeys } from "./market.js";
import {
  decryptSecret, encryptSecret, hashPassword, hashToken, maskKey,
  newSessionToken, passwordNeedsRehash, timingSafeStringEqual,
  verifyDummyPassword, verifyPassword,
} from "./crypto.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { evaluateAlerts } from "./worker.js";
import { OG_IMAGE_BASE64 } from "./og-image.js";

const symbolSchema = z.string().regex(/^[A-Za-z0-9.\-^=&]{1,20}$/).transform((s) => s.toUpperCase());
const SESSION_COOKIE = "sca_session";
const CSRF_COOKIE = "sca_csrf";
const isProd = () => process.env.NODE_ENV === "production";
const cookieSecure = () => isProd() || process.env.COOKIE_SECURE === "true";
const sessionCookieName = () => (isProd() ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE);

declare module "fastify" {
  interface FastifyRequest { user?: User; sessionId?: string; }
}

export function buildApp(store: Store) {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, bodyLimit: 64 * 1024 });
  void app.register(cookie);

  const err = (code: string, message: string) => ({ error: { code, message } });

  // Security headers + CORS allowlist (same-origin default: no CORS headers).
  const corsOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    // API: strict CSP. Web UI (single-service staging mode): same policy the
    // nginx compose service sends (React inline styles need style unsafe-inline).
    reply.header("content-security-policy", req.url.startsWith("/api/")
      ? "default-src 'self'; frame-ancestors 'none'"
      : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
    if (isProd()) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    if (req.url.startsWith("/api/")) reply.header("cache-control", "no-store");
    const origin = req.headers.origin;
    if (origin && corsOrigins.includes(origin)) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-allow-credentials", "true");
      reply.header("vary", "Origin");
      if (req.method === "OPTIONS") {
        reply.header("access-control-allow-methods", "GET,POST,PUT,DELETE,OPTIONS");
        reply.header("access-control-allow-headers", "content-type,x-csrf-token");
        return reply.code(204).send();
      }
    }
  });

  // Rate limiting by class — PostgreSQL-backed counters via store
  // (in-memory fallback for local/test). Fail-closed for auth class.
  async function rateLimit(req: FastifyRequest, reply: FastifyReply, cls: string, limit: number, windowSec: number, subject: string) {
    try {
      const { count, retryAfterSeconds } = await store.rateLimitHit(`${cls}:${subject}`, windowSec);
      if (count > limit) {
        reply.header("retry-after", String(retryAfterSeconds));
        await reply.code(429).send(err("rate_limited", "Too many requests"));
        return false;
      }
      return true;
    } catch {
      if (cls === "auth") { await reply.code(503).send(err("unavailable", "rate limiter unavailable")); return false; }
      req.log.warn({ cls }, "rate limiter error; failing open for non-auth class");
      return true;
    }
  }
  const auditCtx = (req: FastifyRequest) => ({
    ip: req.ip,
    userAgentHash: createHash("sha256").update(String(req.headers["user-agent"] ?? "")).digest("hex").slice(0, 16),
  });

  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof z.ZodError) return reply.code(400).send(err("validation", e.issues[0]?.message ?? "invalid input"));
    if (e instanceof IdempotencyConflictError) return reply.code(409).send(err("idempotency_conflict", e.message));
    if ((e as { statusCode?: number }).statusCode === 413) return reply.code(413).send(err("too_large", "request body too large"));
    const msg = e instanceof Error ? e.message : "internal error";
    const known = /insufficient|limit|already registered|no data|no price|provider HTTP/.test(msg);
    return reply.code(known ? 400 : 500).send(err(known ? "bad_request" : "internal", known ? msg : "internal error"));
  });

  async function requireUser(req: FastifyRequest, reply: FastifyReply) {
    const token = req.cookies[sessionCookieName()] ?? req.cookies[SESSION_COOKIE];
    const session = token ? await store.getSession(hashToken(token)) : null;
    const user = session ? await store.getUserBySession(hashToken(token!)) : null;
    if (!user || !session) { await reply.code(401).send(err("unauthorized", "Login required")); return null; }
    req.user = user; req.sessionId = session.id;
    // CSRF: synchronizer token required on state-changing cookie requests.
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin && corsOrigins.length && !corsOrigins.includes(origin) && !origin.includes(req.headers.host ?? "\0")) {
        await reply.code(403).send(err("csrf", "origin not allowed")); return null;
      }
      const presented = String(req.headers["x-csrf-token"] ?? "");
      if (!session.csrfTokenHash || !presented || !timingSafeStringEqual(hashToken(presented), session.csrfTokenHash)) {
        await reply.code(403).send(err("csrf", "missing or invalid CSRF token")); return null;
      }
    }
    // Endpoint-class rate limits (per user).
    const url = req.url;
    const cls = /\/portfolio\/(orders|basket)/.test(url) ? ["orders", 30, 60]
      : /\/(catalog|search|stocks\/|comparison|coach)/.test(url) && req.method === "GET" ? ["market", 60, 60]
      : ["api", 300, 60];
    if (!(await rateLimit(req, reply, cls[0] as string, cls[1] as number, cls[2] as number, user.id))) return null;
    return user;
  }
  function requireRole(user: User, reply: FastifyReply, roles: string[]) {
    if (!roles.includes(user.role)) {
      void reply.code(403).send(err("forbidden", "Insufficient role"));
      return false;
    }
    return true;
  }
  async function providerKeys(userId: string): Promise<ProviderKeys> {
    const s = await store.getSettings(userId);
    return {
      mode: s.mode,
      finnhub: (s.finnhubKeyEncrypted ? decryptSecret(s.finnhubKeyEncrypted) : null) ?? process.env.FINNHUB_API_KEY ?? null,
      alphaVantage: (s.alphaVantageKeyEncrypted ? decryptSecret(s.alphaVantageKeyEncrypted) : null) ?? process.env.ALPHA_VANTAGE_API_KEY ?? null,
    };
  }
  const publicQuote = (q: Awaited<ReturnType<typeof getQuote>>) => {
    const { closes: _c, bars: _b, ...rest } = q;
    return { ...rest, simulated: false };
  };

  /* health */
  app.get("/healthz", async () => ({ ok: true, store: store.kind }));

  /* Social preview image (og:image / twitter:image in apps/web/index.html).
   * Base64-embedded PNG decoded once at startup; registered as a real route
   * so it wins over the single-service SPA fallback below. Public: crawlers
   * (LinkedIn/X) fetch it unauthenticated. */
  const ogImage = Buffer.from(OG_IMAGE_BASE64, "base64");
  app.get("/og-image.png", async (_req, reply) =>
    reply
      .header("content-type", "image/png")
      .header("content-length", String(ogImage.length))
      .header("cache-control", "public, max-age=86400")
      .send(ogImage));
  app.get("/readyz", async (_req, reply) => {
    try { await store.getComparison("00000000-0000-0000-0000-000000000000"); return { ok: true }; }
    catch { return reply.code(503).send(err("not_ready", "store unavailable")); }
  });

  /* auth */
  const authBody = z.object({
    email: z.string().email().max(200), password: z.string().min(12).max(128),
    name: z.string().min(1).max(100).optional(),
  }).strict();
  async function startSession(req: FastifyRequest, reply: FastifyReply, user: User) {
    // Rotation: any pre-login session presented is revoked.
    const old = req.cookies[sessionCookieName()] ?? req.cookies[SESSION_COOKIE];
    if (old) await store.deleteSession(hashToken(old)).catch(() => undefined);
    const token = newSessionToken();
    const csrf = newSessionToken();
    await store.createSession(user.id, hashToken(token), new Date(Date.now() + SESSION_ABSOLUTE_MS), hashToken(csrf));
    await store.ensureSeed(user.id);
    reply.setCookie(sessionCookieName(), token, {
      httpOnly: true, sameSite: "lax", path: "/",
      secure: cookieSecure(), maxAge: SESSION_ABSOLUTE_MS / 1000,
    });
    reply.setCookie(CSRF_COOKIE, csrf, {
      httpOnly: false, sameSite: "lax", path: "/",
      secure: cookieSecure(), maxAge: SESSION_ABSOLUTE_MS / 1000,
    });
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role }, csrfToken: csrf };
  }
  const registrationMode = () => process.env.REGISTRATION_MODE ?? (isProd() ? "closed" : "open");
  app.post("/api/v1/auth/register", async (req, reply) => {
    const body = authBody.parse(req.body);
    if (!(await rateLimit(req, reply, "auth", 10, 900, `${req.ip}:${body.email.toLowerCase()}`))) return;
    if (registrationMode() !== "open") return reply.code(403).send(err("forbidden", "registration is closed"));
    let user: User;
    try {
      user = await store.createUser(body.email.toLowerCase(), body.name ?? body.email, hashPassword(body.password), "user");
    } catch {
      // Generic error: no account-enumeration signal.
      return reply.code(400).send(err("bad_request", "registration failed"));
    }
    await store.audit(user.id, "auth.register", auditCtx(req));
    return startSession(req, reply, user);
  });
  app.post("/api/v1/auth/login", async (req, reply) => {
    const body = authBody.parse(req.body);
    if (!(await rateLimit(req, reply, "auth", 10, 900, `${req.ip}:${body.email.toLowerCase()}`))) return;
    const user = await store.getUserByEmail(body.email.toLowerCase());
    if (!user) verifyDummyPassword(body.password);
    if (!user || !verifyPassword(body.password, user.passwordHash)) {
      await store.audit(user?.id ?? null, "auth.login_failed", auditCtx(req));
      return reply.code(401).send(err("unauthorized", "Invalid email or password"));
    }
    if (passwordNeedsRehash(user.passwordHash)) {
      await store.updatePasswordHash(user.id, hashPassword(body.password)).catch(() => undefined);
    }
    await store.audit(user.id, "auth.login", auditCtx(req));
    return startSession(req, reply, user);
  });
  app.post("/api/v1/auth/logout", async (req, reply) => {
    const token = req.cookies[sessionCookieName()] ?? req.cookies[SESSION_COOKIE];
    const session = token ? await store.getSession(hashToken(token)) : null;
    if (token) await store.deleteSession(hashToken(token));
    if (session) await store.audit(session.userId, "auth.logout", auditCtx(req));
    reply.clearCookie(sessionCookieName(), { path: "/", httpOnly: true, sameSite: "lax", secure: cookieSecure() });
    reply.clearCookie(CSRF_COOKIE, { path: "/", sameSite: "lax", secure: cookieSecure() });
    return { ok: true };
  });
  app.post("/api/v1/auth/logout-all", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const n = await store.deleteAllSessions(user.id);
    await store.audit(user.id, "auth.logout_all", { ...auditCtx(req), count: n });
    reply.clearCookie(sessionCookieName(), { path: "/", httpOnly: true, sameSite: "lax", secure: cookieSecure() });
    reply.clearCookie(CSRF_COOKIE, { path: "/", sameSite: "lax", secure: cookieSecure() });
    return { ok: true, revoked: n };
  });
  app.get("/api/v1/auth/sessions", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const sessions = await store.listSessions(user.id);
    return { sessions: sessions.map(({ csrfTokenHash: _c, userId: _u, ...s }) => ({ ...s, current: s.id === req.sessionId })) };
  });
  app.delete("/api/v1/auth/sessions/:id", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const ok = await store.deleteSessionById(user.id, (req.params as { id: string }).id);
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "session not found"));
  });
  app.get("/api/v1/auth/me", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  });
  /* Password reset: CLI-assisted issuance (operator), token redemption here.
     Generic responses; single-use hashed tokens; sessions revoked on reset. */
  app.post("/api/v1/auth/password-reset/request", async (req, reply) => {
    const { email } = z.object({ email: z.string().email().max(200) }).strict().parse(req.body);
    if (!(await rateLimit(req, reply, "auth", 10, 900, `${req.ip}:${email.toLowerCase()}`))) return;
    return { ok: true, message: "If the account exists, reset instructions will be provided by the operator." };
  });
  app.post("/api/v1/auth/password-reset/redeem", async (req, reply) => {
    const body = z.object({ token: z.string().min(20).max(200), password: z.string().min(12).max(128) }).strict().parse(req.body);
    if (!(await rateLimit(req, reply, "auth", 10, 900, req.ip))) return;
    const userId = await store.consumePasswordReset(hashToken(body.token), hashPassword(body.password));
    if (!userId) return reply.code(400).send(err("bad_request", "invalid or expired reset token"));
    await store.audit(userId, "auth.password_reset", auditCtx(req));
    return { ok: true };
  });
  /* Admin: role management (owner only), audited, sessions revoked. */
  app.put("/api/v1/admin/users/:id/role", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user || !requireRole(user, reply, ["owner"])) return;
    const { role } = z.object({ role: z.enum(["owner", "admin", "user"]) }).strict().parse(req.body);
    const targetId = (req.params as { id: string }).id;
    if (targetId === user.id) return reply.code(400).send(err("bad_request", "cannot change own role"));
    const ok = await store.setUserRole(targetId, role);
    if (!ok) return reply.code(404).send(err("not_found", "user not found"));
    await store.deleteAllSessions(targetId);
    await store.audit(user.id, "role.changed", { ...auditCtx(req), toRole: role });
    return { ok: true };
  });

  /* catalog + search (authenticated; prices labelled with source/asOf) */
  app.get("/api/v1/catalog", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const market = (req.query as { market?: string }).market;
    const entries = CATALOG.filter((c) => !market || c.market === market);
    const keys = await providerKeys(user.id);
    const priced = await Promise.allSettled(entries.map(async (c) => ({
      ...c, quote: publicQuote(await getQuote(c.symbol, keys, "1mo")),
    })));
    const items = priced.filter((p) => p.status === "fulfilled").map((p) => (p as PromiseFulfilledResult<unknown>).value);
    const movers = (m: string) => {
      const list = (items as { market: string; quote: { changePercent: number | null } }[])
        .filter((i) => i.market === m && i.quote.changePercent != null)
        .sort((a, b) => (b.quote.changePercent ?? 0) - (a.quote.changePercent ?? 0));
      return { gainers: list.slice(0, 5), losers: list.slice(-5).reverse() };
    };
    return {
      items, unavailable: entries.length - items.length,
      movers: { IN: movers("IN"), INTL: movers("INTL") },
      disclaimer: "Market data via public feeds; may be delayed. Not financial advice.",
    };
  });
  app.get("/api/v1/search", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const q = z.string().min(2).max(40).parse((req.query as { q?: string }).q ?? "");
    const results = await searchStocks(q) as { market: string }[];
    return {
      indian: results.filter((r) => r.market === "IN"),
      international: results.filter((r) => r.market === "INTL"),
    };
  });

  /* comparison */
  async function comparisonPayload(userId: string) {
    const symbols = await store.getComparison(userId);
    const keys = await providerKeys(userId);
    const settled = await Promise.allSettled(symbols.map(async (s) => publicQuote(await getQuote(s, keys))));
    const stocks = settled.filter((p) => p.status === "fulfilled").map((p) => (p as PromiseFulfilledResult<ReturnType<typeof publicQuote>>).value);
    const ranked = [...stocks].sort((a, b) => (b.score?.score ?? 0) - (a.score?.score ?? 0));
    return {
      indian: stocks.filter((s) => s.market === "IN"),
      international: stocks.filter((s) => s.market === "INTL"),
      verdict: ranked[0]
        ? { symbol: ranked[0].symbol, score: ranked[0].score?.score, label: ranked[0].score?.label, reasons: ranked[0].score?.reasons, cautions: ranked[0].score?.cautions }
        : null,
      disclaimer: "Trend score only — not financial advice.",
    };
  }
  app.get("/api/v1/comparison", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    return comparisonPayload(user.id);
  });
  app.post("/api/v1/comparison", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { symbol } = z.object({ symbol: symbolSchema }).strict().parse(req.body);
    await getQuote(symbol, await providerKeys(user.id), "1mo"); // verify it prices; never add fake tickers
    await store.addComparison(user.id, symbol);
    return comparisonPayload(user.id);
  });
  app.delete("/api/v1/comparison/:symbol", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const symbol = symbolSchema.parse((req.params as { symbol: string }).symbol);
    await store.removeComparison(user.id, symbol);
    return comparisonPayload(user.id);
  });

  /* stock detail */
  app.get("/api/v1/stocks/:symbol/detail", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const symbol = symbolSchema.parse((req.params as { symbol: string }).symbol);
    const range = z.enum(["1mo", "3mo", "6mo", "1y"]).catch("6mo").parse((req.query as { range?: string }).range);
    const q = await getQuote(symbol, await providerKeys(user.id), range);
    return {
      ...publicQuote(q), bars: q.bars,
      indicators: {
        sma20: sma(q.closes, 20), sma50: sma(q.closes, 50), ema20: ema(q.closes, 20),
        rsi14: rsi(q.closes), macd: macd(q.closes), bollinger: bollinger(q.closes),
      },
    };
  });

  /* watchlists */
  app.get("/api/v1/watchlists", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const lists = await store.listWatchlists(user.id);
    const keys = await providerKeys(user.id);
    return {
      watchlists: await Promise.all(lists.map(async (w) => ({
        ...w,
        indian: w.symbols.filter((s) => marketOf(s) === "IN"),
        international: w.symbols.filter((s) => marketOf(s) === "INTL"),
        quotes: (await Promise.allSettled(w.symbols.map(async (s) => publicQuote(await getQuote(s, keys, "1mo")))))
          .filter((p) => p.status === "fulfilled").map((p) => (p as PromiseFulfilledResult<unknown>).value),
      }))),
    };
  });
  app.post("/api/v1/watchlists", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { name } = z.object({ name: z.string().min(1).max(60) }).strict().parse(req.body);
    return { watchlist: await store.createWatchlist(user.id, name) };
  });
  app.put("/api/v1/watchlists/:id", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { name } = z.object({ name: z.string().min(1).max(60) }).strict().parse(req.body);
    const ok = await store.renameWatchlist(user.id, (req.params as { id: string }).id, name);
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "watchlist not found"));
  });
  app.delete("/api/v1/watchlists/:id", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const ok = await store.deleteWatchlist(user.id, (req.params as { id: string }).id);
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "watchlist not found"));
  });
  app.post("/api/v1/watchlists/:id/items", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { symbol } = z.object({ symbol: symbolSchema }).strict().parse(req.body);
    await getQuote(symbol, await providerKeys(user.id), "1mo");
    const ok = await store.addWatchlistItem(user.id, (req.params as { id: string }).id, symbol);
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "watchlist not found"));
  });
  app.delete("/api/v1/watchlists/:id/items/:symbol", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const p = req.params as { id: string; symbol: string };
    const ok = await store.removeWatchlistItem(user.id, p.id, symbolSchema.parse(p.symbol));
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "item not found"));
  });

  /* paper portfolio (SIMULATED — virtual funds only) */
  async function portfolioPayload(userId: string) {
    const p = await store.getPortfolio(userId);
    const keys = await providerKeys(userId);
    const holdings = await Promise.all(p.holdings.map(async (h) => {
      try {
        const q = await getQuote(h.symbol, keys, "1mo");
        return { ...h, market: marketOf(h.symbol), livePrice: q.price, source: q.source, asOf: q.asOf, ...holdingPnl(h, q.price) };
      } catch {
        return { ...h, market: marketOf(h.symbol), livePrice: null, source: null, asOf: null, invested: h.quantity * h.avgPrice, current: null, pnl: null, pnlPercent: null };
      }
    }));
    return { simulated: true, label: "Paper trading — virtual funds, no real orders", wallets: p.wallets, holdings, orders: p.orders };
  }
  app.get("/api/v1/portfolio", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    return portfolioPayload(user.id);
  });
  const orderBody = z.object({
    symbol: symbolSchema, side: z.enum(["buy", "sell"]),
    quantity: z.number().int().min(1).max(100_000),
    idempotencyKey: z.string().min(8).max(100),
  });
  app.post("/api/v1/portfolio/orders", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const body = orderBody.parse(req.body);
    if (body.symbol.startsWith("^")) return reply.code(400).send(err("bad_request", "indices cannot be paper-traded"));
    const q = await getQuote(body.symbol, await providerKeys(user.id), "1mo");
    const { order, duplicate } = await store.placeOrder(user.id, { ...body, price: q.price });
    return { simulated: true, order, duplicate, priceSource: q.source, priceAsOf: q.asOf };
  });
  app.post("/api/v1/portfolio/basket", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { amount, market, idempotencyKey } = z.object({
      amount: z.number().min(100).max(10_000_000), market: z.enum(["IN", "INTL"]),
      idempotencyKey: z.string().min(8).max(100),
    }).parse(req.body);
    const symbols = (await store.getComparison(user.id)).filter((s) => marketOf(s) === market && !s.startsWith("^"));
    const keys = await providerKeys(user.id);
    const prices: Record<string, number> = {};
    for (const s of symbols) { try { prices[s] = (await getQuote(s, keys, "1mo")).price; } catch { /* skip unpriced */ } }
    const plan = basketPlan(symbols, prices, amount);
    const orders = [];
    for (const leg of plan) {
      const { order, duplicate } = await store.placeOrder(user.id, {
        symbol: leg.symbol, side: "buy", quantity: leg.quantity, price: leg.price,
        idempotencyKey: `${idempotencyKey}:${leg.symbol}`,
      });
      orders.push({ order, duplicate });
    }
    await store.audit(user.id, "paper.basket", { market, count: orders.length });
    return { simulated: true, orders };
  });
  app.post("/api/v1/portfolio/reset", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    await store.resetPortfolio(user.id);
    return portfolioPayload(user.id);
  });

  /* alerts (GTT-style; evaluation writes outbox events transactionally) */
  app.get("/api/v1/alerts", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const keys = await providerKeys(user.id);
    await evaluateAlerts(store, user.id, async (s) => (await getQuote(s, keys, "1mo")).price).catch(() => 0);
    return { alerts: await store.listAlerts(user.id) };
  });
  app.post("/api/v1/alerts", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const body = z.object({
      symbol: symbolSchema, condition: z.enum(["above", "below"]),
      targetPrice: z.number().positive(),
      paperOrderQty: z.number().int().min(1).max(100_000).nullable().optional(),
      paperOrderSide: z.enum(["buy", "sell"]).nullable().optional(),
    }).parse(req.body);
    const alert = await store.createAlert(user.id, {
      symbol: body.symbol, condition: body.condition, targetPrice: body.targetPrice,
      paperOrderQty: body.paperOrderQty ?? null, paperOrderSide: body.paperOrderSide ?? null,
    });
    await store.audit(user.id, "alert.create", { symbol: body.symbol });
    return { alert };
  });
  app.delete("/api/v1/alerts/:id", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const ok = await store.deleteAlert(user.id, (req.params as { id: string }).id);
    if (ok) await store.audit(user.id, "alert.delete", {});
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "alert not found"));
  });

  /* trend coach + SIP simulator */
  app.get("/api/v1/coach", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const keys = await providerKeys(user.id);
    const p = await store.getPortfolio(user.id);
    const enriched = await Promise.all(p.holdings.map(async (h) => {
      try {
        const q = await getQuote(h.symbol, keys);
        const pnl = holdingPnl(h, q.price);
        return { symbol: h.symbol, currentValue: pnl.current, pnlPercent: pnl.pnlPercent, rsi: rsi(q.closes), score: q.score?.score ?? null };
      } catch { return null; }
    }));
    const holdings = enriched.filter((x): x is NonNullable<typeof x> => x != null);
    const bench = async (symbol: string) => {
      try {
        const q = await getQuote(symbol, keys, "3mo");
        const c = q.closes;
        return c.length > 21 ? ((c[c.length - 1] - c[c.length - 22]) / c[c.length - 22]) * 100 : null;
      } catch { return null; }
    };
    const invested = p.holdings.reduce((a, h) => a + h.quantity * h.avgPrice, 0);
    const current = holdings.reduce((a, h) => a + h.currentValue, 0);
    const portfolioReturn = invested > 0 ? ((current - invested) / invested) * 100 : null;
    return {
      simulated: true,
      nudges: coachNudges({ holdings, portfolioReturnPercent: portfolioReturn, benchmarkReturnPercent: await bench("^NSEI"), benchmarkName: "NIFTY 50" }),
      benchmarks: { nifty1mPercent: await bench("^NSEI"), sp5001mPercent: await bench("^GSPC") },
      portfolioReturnPercent: portfolioReturn,
      disclaimer: "Paper portfolio coaching only — not financial advice.",
    };
  });
  app.post("/api/v1/simulate/sip", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const body = z.object({
      monthly: z.number().min(100).max(10_000_000), years: z.number().min(1).max(40),
      assumedAnnualReturnPercent: z.number().min(-10).max(30),
    }).parse(req.body);
    return sipProjection(body.monthly, body.years, body.assumedAnnualReturnPercent);
  });

  /* data-source settings — owner/admin only; keys write-only, encrypted at rest */
  app.get("/api/v1/settings/data-source", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user || !requireRole(user, reply, ["owner", "admin"])) return;
    const s = await store.getSettings(user.id);
    const finnhub = s.finnhubKeyEncrypted ? decryptSecret(s.finnhubKeyEncrypted) : null;
    const av = s.alphaVantageKeyEncrypted ? decryptSecret(s.alphaVantageKeyEncrypted) : null;
    return {
      mode: s.mode,
      finnhub: { configured: Boolean(finnhub), masked: maskKey(finnhub) },
      alphaVantage: { configured: Boolean(av), masked: maskKey(av) },
    };
  });
  app.put("/api/v1/settings/data-source", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user || !requireRole(user, reply, ["owner", "admin"])) return;
    const body = z.object({
      mode: z.enum(["auto", "yahoo", "finnhub", "alpha_vantage"]),
      finnhubApiKey: z.string().max(200).nullable().optional(),
      alphaVantageApiKey: z.string().max(200).nullable().optional(),
    }).parse(req.body);
    const current = await store.getSettings(user.id);
    const next = { ...current, mode: body.mode };
    if (body.finnhubApiKey !== undefined) {
      next.finnhubKeyEncrypted = body.finnhubApiKey ? encryptSecret(body.finnhubApiKey) : null;
    }
    if (body.alphaVantageApiKey !== undefined) {
      next.alphaVantageKeyEncrypted = body.alphaVantageApiKey ? encryptSecret(body.alphaVantageApiKey) : null;
    }
    await store.saveSettings(user.id, next);
    await store.audit(user.id, "settings.data-source", { ...auditCtx(req), mode: body.mode });
    return { ok: true, mode: body.mode };
  });

  /* Single-service mode (Phase 6 staging): API also serves the built web UI
   * same-origin, so session/CSRF cookies work without a second service.
   * Opt-in via SERVE_STATIC_WEB=1; compose keeps using nginx. */
  if (process.env.SERVE_STATIC_WEB === "1") {
    const candidates = [
      process.env.WEB_DIST_DIR,
      join(process.cwd(), "apps/web/dist"),
      join(process.cwd(), "../web/dist"),
      resolve(new URL(".", import.meta.url).pathname, "../../web/dist"),
    ].filter(Boolean) as string[];
    const distDir = candidates.map((c) => resolve(c)).find((c) => existsSync(join(c, "index.html")));
    if (!distDir) {
      app.log.warn({ candidates }, "SERVE_STATIC_WEB=1 but no web dist found; UI not served");
    } else {
      const MIME: Record<string, string> = {
        ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".json": "application/json",
        ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
        ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json",
      };
      const serveFile = (reply: FastifyReply, file: string) => {
        const immutable = file.includes(`${sep}assets${sep}`);
        return reply
          .header("content-type", MIME[extname(file)] ?? "application/octet-stream")
          .header("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache")
          .send(readFileSync(file));
      };
      app.setNotFoundHandler((req, reply) => {
        const path = decodeURIComponent(req.url.split("?")[0]);
        if (req.method !== "GET" || path.startsWith("/api/")) {
          return reply.code(404).send(err("not_found", "not found"));
        }
        const target = resolve(join(distDir, `.${path}`));
        if (target !== distDir && !target.startsWith(distDir + sep)) {
          return reply.code(404).send(err("not_found", "not found"));
        }
        if (extname(target) && existsSync(target)) return serveFile(reply, target);
        return serveFile(reply, join(distDir, "index.html")); // SPA fallback
      });
      app.log.info({ distDir }, "serving static web UI (single-service mode)");
    }
  }

  return app;
}
