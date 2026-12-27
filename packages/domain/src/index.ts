/**
 * @sca/domain — pure business logic. No I/O, no framework, no runtime deps.
 * Scoring, indicators, paper-trading maths, alert evaluation, coach nudges.
 */

export type Market = "IN" | "INTL";
export type Currency = "INR" | "USD";

export function marketOf(symbol: string): Market {
  return /\.(NS|BO)$/i.test(symbol) || symbol.startsWith("^NSE") || symbol.startsWith("^BSE")
    ? "IN"
    : "INTL";
}
export function currencyOf(symbol: string): Currency {
  return marketOf(symbol) === "IN" ? "INR" : "USD";
}

/* ---------------- indicators ---------------- */

export function sma(values: number[], period: number): number | null {
  if (values.length < period || period <= 0) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

export function ema(values: number[], period: number): number | null {
  if (values.length < period || period <= 0) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function rsi(values: number[], period = 14): number | null {
  if (values.length < period + 1) return null;
  let gain = 0, loss = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / period / (loss / period);
  return 100 - 100 / (1 + rs);
}

export function macd(values: number[]): { macd: number; signal: number; histogram: number } | null {
  if (values.length < 35) return null;
  const series: number[] = [];
  for (let i = 26; i <= values.length; i++) {
    const fast = ema(values.slice(0, i), 12);
    const slow = ema(values.slice(0, i), 26);
    if (fast != null && slow != null) series.push(fast - slow);
  }
  if (series.length < 9) return null;
  const signal = ema(series, 9);
  if (signal == null) return null;
  const m = series[series.length - 1];
  return { macd: m, signal, histogram: m - signal };
}

export function bollinger(values: number[], period = 20, mult = 2) {
  const mid = sma(values, period);
  if (mid == null) return null;
  const slice = values.slice(-period);
  const variance = slice.reduce((a, b) => a + (b - mid) ** 2, 0) / period;
  const sd = Math.sqrt(variance);
  return { middle: mid, upper: mid + mult * sd, lower: mid - mult * sd, sd };
}

export function pctReturn(values: number[], sessionsAgo: number): number | null {
  if (values.length <= sessionsAgo) return null;
  const then = values[values.length - 1 - sessionsAgo];
  if (!then) return null;
  return ((values[values.length - 1] - then) / then) * 100;
}

export function volatility(values: number[], period = 21): number | null {
  if (values.length < period + 1) return null;
  const rets: number[] = [];
  for (let i = values.length - period; i < values.length; i++) {
    if (values[i - 1]) rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 2) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return sd * Math.sqrt(252) * 100; // annualised %
}

/* ---------------- momentum score ---------------- */

export interface ScoreBreakdown {
  score: number; // 0-100
  label: "Strong uptrend" | "Uptrend" | "Neutral" | "Downtrend" | "Strong downtrend";
  components: Record<string, number>;
  reasons: string[];
  cautions: string[];
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Transparent 0-100 momentum score, same recipe as the original app:
 * 5/21/63-session returns, price vs SMA20/50, RSI14, volatility, 52w position.
 */
export function momentumScore(closes: number[], week52High?: number | null, week52Low?: number | null): ScoreBreakdown {
  const reasons: string[] = [];
  const cautions: string[] = [];
  const price = closes[closes.length - 1] ?? 0;
  const r5 = pctReturn(closes, 5) ?? 0;
  const r21 = pctReturn(closes, 21) ?? 0;
  const r63 = pctReturn(closes, 63) ?? pctReturn(closes, Math.max(1, closes.length - 1)) ?? 0;
  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  const r = rsi(closes);
  const vol = volatility(closes);

  const cReturn = clamp(50 + r5 * 1.2 + r21 * 1.0 + r63 * 0.45, 0, 100);
  let cTrend = 50;
  if (s20 != null) cTrend += price > s20 ? 18 : -18;
  if (s50 != null) cTrend += price > s50 ? 18 : -18;
  if (s20 != null && s50 != null) cTrend += s20 > s50 ? 14 : -14;
  cTrend = clamp(cTrend, 0, 100);
  const cRsi = r == null ? 50 : clamp(r, 0, 100);
  const cVol = vol == null ? 50 : clamp(100 - Math.max(0, vol - 18) * 1.6, 5, 100);
  let c52 = 50;
  if (week52High != null && week52Low != null && week52High > week52Low) {
    c52 = clamp(((price - week52Low) / (week52High - week52Low)) * 100, 0, 100);
  }

  const score = Math.round(cReturn * 0.38 + cTrend * 0.27 + cRsi * 0.13 + cVol * 0.1 + c52 * 0.12);
  if (r21 > 3) reasons.push(`Up ${r21.toFixed(1)}% in ~1 month`);
  if (r63 > 8) reasons.push(`Up ${r63.toFixed(1)}% in ~3 months`);
  if (s20 != null && price > s20) reasons.push("Trading above its 20-day average");
  if (s20 != null && s50 != null && s20 > s50) reasons.push("20-day average above 50-day (uptrend structure)");
  if (r21 < -3) cautions.push(`Down ${Math.abs(r21).toFixed(1)}% in ~1 month`);
  if (s20 != null && price < s20) cautions.push("Trading below its 20-day average");
  if (r != null && r > 72) cautions.push(`RSI ${r.toFixed(0)} — extended, pullback risk`);
  if (r != null && r < 30) cautions.push(`RSI ${r.toFixed(0)} — oversold, falling-knife risk`);
  if (vol != null && vol > 45) cautions.push(`High volatility (${vol.toFixed(0)}% annualised)`);
  if (!reasons.length) reasons.push("No strong trend signal right now");
  if (!cautions.length) cautions.push("Trend can reverse; this is not financial advice");

  const label = score >= 72 ? "Strong uptrend" : score >= 58 ? "Uptrend" : score >= 43 ? "Neutral" : score >= 29 ? "Downtrend" : "Strong downtrend";
  return {
    score, label, reasons, cautions,
    components: { returns: Math.round(cReturn), trend: Math.round(cTrend), rsi: Math.round(cRsi), volatility: Math.round(cVol), week52: Math.round(c52) },
  };
}

/* ---------------- paper trading maths ---------------- */

export interface Holding { symbol: string; quantity: number; avgPrice: number; }

export function applyBuy(h: Holding | null, symbol: string, qty: number, price: number): Holding {
  if (qty <= 0 || price <= 0) throw new Error("qty and price must be positive");
  if (!h) return { symbol, quantity: qty, avgPrice: price };
  const totalQty = h.quantity + qty;
  return { symbol, quantity: totalQty, avgPrice: (h.quantity * h.avgPrice + qty * price) / totalQty };
}

export function applySell(h: Holding, qty: number, price: number): { holding: Holding | null; realisedPnl: number } {
  if (qty <= 0 || price <= 0) throw new Error("qty and price must be positive");
  if (qty > h.quantity) throw new Error("insufficient holdings");
  const realisedPnl = (price - h.avgPrice) * qty;
  const remaining = h.quantity - qty;
  return { holding: remaining === 0 ? null : { ...h, quantity: remaining }, realisedPnl };
}

export function holdingPnl(h: Holding, livePrice: number) {
  const invested = h.quantity * h.avgPrice;
  const current = h.quantity * livePrice;
  return { invested, current, pnl: current - invested, pnlPercent: invested ? ((current - invested) / invested) * 100 : 0 };
}

/** Equal-weight basket: split amount across symbols, whole shares only. */
export function basketPlan(symbols: string[], prices: Record<string, number>, amount: number) {
  const usable = symbols.filter((s) => prices[s] > 0);
  if (!usable.length || amount <= 0) return [] as { symbol: string; quantity: number; price: number; cost: number }[];
  const per = amount / usable.length;
  return usable
    .map((symbol) => {
      const quantity = Math.floor(per / prices[symbol]);
      return { symbol, quantity, price: prices[symbol], cost: quantity * prices[symbol] };
    })
    .filter((x) => x.quantity > 0);
}

/* ---------------- alerts ---------------- */

export type AlertCondition = "above" | "below";
export function alertTriggered(condition: AlertCondition, target: number, price: number): boolean {
  return condition === "above" ? price >= target : price <= target;
}

/* ---------------- trend coach ---------------- */

export interface CoachInput {
  holdings: { symbol: string; currentValue: number; pnlPercent: number; rsi: number | null; score: number | null }[];
  portfolioReturnPercent: number | null;
  benchmarkReturnPercent: number | null;
  benchmarkName: string;
}
export function coachNudges(input: CoachInput): string[] {
  const nudges: string[] = [];
  const total = input.holdings.reduce((a, h) => a + h.currentValue, 0);
  for (const h of input.holdings) {
    if (total > 0 && h.currentValue / total > 0.3) {
      nudges.push(`${h.symbol} is ${((h.currentValue / total) * 100).toFixed(0)}% of your paper portfolio — concentration risk above 30%.`);
    }
    if (h.rsi != null && h.rsi > 70) nudges.push(`${h.symbol} RSI is ${h.rsi.toFixed(0)} — buying more here means chasing strength.`);
    if (h.score != null && h.score < 35 && h.pnlPercent < -8) {
      nudges.push(`${h.symbol} is down ${Math.abs(h.pnlPercent).toFixed(1)}% with a weak trend score (${h.score}) — averaging down a falling trend needs a written reason.`);
    }
  }
  if (input.portfolioReturnPercent != null && input.benchmarkReturnPercent != null) {
    const alpha = input.portfolioReturnPercent - input.benchmarkReturnPercent;
    nudges.push(
      alpha >= 0
        ? `Your paper portfolio is beating ${input.benchmarkName} by ${alpha.toFixed(1)}% over the measured window.`
        : `Your paper portfolio is trailing ${input.benchmarkName} by ${Math.abs(alpha).toFixed(1)}% over the measured window.`,
    );
  }
  if (!nudges.length) nudges.push("No risk nudges right now. Keep position sizes sane and review weekly.");
  return nudges;
}

/* ---------------- SIP simulator ---------------- */

export function sipProjection(monthly: number, years: number, assumedAnnualReturnPercent: number) {
  const months = Math.round(years * 12);
  const i = assumedAnnualReturnPercent / 100 / 12;
  const invested = monthly * months;
  const future = i === 0 ? invested : monthly * ((Math.pow(1 + i, months) - 1) / i) * (1 + i);
  return { invested, estimatedValue: future, estimatedGain: future - invested, assumption: `${assumedAnnualReturnPercent}% p.a. assumed — not a promise` };
}
