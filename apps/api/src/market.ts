/**
 * Market data providers. Yahoo Finance public endpoints are the no-key
 * primary; Finnhub / Alpha Vantage are optional when a key is configured.
 * With a key configured, the provider refreshes the current price on top of
 * the Yahoo base quote — and if Yahoo itself fails (e.g. its unofficial
 * endpoints block the host's datacenter IP, as on Render), the key provider
 * becomes the fallback source for the whole quote, so prices do not go
 * blank. Fallback history may be unavailable (Finnhub candles are premium
 * on free plans); that is labelled via `historyUnavailable`, never faked.
 * Every quote carries source + asOf + marketState. Prices are never invented:
 * on provider failure the caller gets an error/stale label, not a fake number.
 * NOTE: Yahoo unofficial endpoints have no SLA and ToS/redistribution risk —
 * see README "Data licensing" before any public/commercial launch.
 */
import { currencyOf, marketOf, momentumScore, type Market } from "@sca/domain";

export interface CatalogEntry { symbol: string; name: string; market: Market; pack: string; }
export interface Quote {
  symbol: string; name: string; market: Market; currency: string;
  price: number; changePercent: number | null;
  source: string; asOf: string; marketState: "live" | "delayed" | "closed";
  week52High: number | null; week52Low: number | null;
  closes: number[]; bars: { t: number; o: number; h: number; l: number; c: number; v: number }[];
  score: ReturnType<typeof momentumScore> | null;
  /** True when only a current price could be fetched (key-provider fallback
   *  without usable history): closes/bars/score are empty/null, honestly. */
  historyUnavailable?: boolean;
}

const IN_MAJORS: [string, string][] = [
  ["RELIANCE.NS", "Reliance Industries"], ["TCS.NS", "Tata Consultancy Services"],
  ["INFY.NS", "Infosys"], ["HDFCBANK.NS", "HDFC Bank"], ["ICICIBANK.NS", "ICICI Bank"],
  ["SBIN.NS", "State Bank of India"], ["ITC.NS", "ITC"], ["LT.NS", "Larsen & Toubro"],
  ["AXISBANK.NS", "Axis Bank"], ["KOTAKBANK.NS", "Kotak Mahindra Bank"],
  ["BHARTIARTL.NS", "Bharti Airtel"], ["HINDUNILVR.NS", "Hindustan Unilever"],
  ["BAJFINANCE.NS", "Bajaj Finance"], ["MARUTI.NS", "Maruti Suzuki"],
  ["SUNPHARMA.NS", "Sun Pharmaceutical"], ["TITAN.NS", "Titan Company"],
  ["WIPRO.NS", "Wipro"], ["HCLTECH.NS", "HCL Technologies"],
  ["ASIANPAINT.NS", "Asian Paints"], ["NTPC.NS", "NTPC"], ["POWERGRID.NS", "Power Grid"],
  ["ONGC.NS", "ONGC"], ["COALINDIA.NS", "Coal India"], ["ADANIENT.NS", "Adani Enterprises"],
  ["ADANIPORTS.NS", "Adani Ports"], ["ULTRACEMCO.NS", "UltraTech Cement"],
  ["NESTLEIND.NS", "Nestle India"], ["JSWSTEEL.NS", "JSW Steel"], ["TATASTEEL.NS", "Tata Steel"],
  ["TMPV.NS", "Tata Motors Passenger Vehicles"], ["ETERNAL.NS", "Eternal (Zomato)"],
  ["INDIGO.NS", "IndiGo (InterGlobe Aviation)"], ["TRENT.NS", "Trent"],
  ["BEL.NS", "Bharat Electronics"], ["HAL.NS", "Hindustan Aeronautics"],
  ["DMART.NS", "Avenue Supermarts (DMart)"], ["PIDILITIND.NS", "Pidilite Industries"],
  ["DIVISLAB.NS", "Divi's Laboratories"], ["DRREDDY.NS", "Dr Reddy's Laboratories"],
  ["CIPLA.NS", "Cipla"], ["GRASIM.NS", "Grasim Industries"],
];
const IN_FINANCE_ETF: [string, string][] = [
  ["MOTILALOFS.NS", "Motilal Oswal Financial Services"], ["BAJAJFINSV.NS", "Bajaj Finserv"],
  ["SBILIFE.NS", "SBI Life Insurance"], ["HDFCLIFE.NS", "HDFC Life Insurance"],
  ["ICICIPRULI.NS", "ICICI Prudential Life"], ["SHRIRAMFIN.NS", "Shriram Finance"],
  ["CHOLAFIN.NS", "Cholamandalam Investment"], ["MUTHOOTFIN.NS", "Muthoot Finance"],
  ["ANGELONE.NS", "Angel One"], ["BSE.NS", "BSE Ltd"], ["MCX.NS", "MCX"],
  ["CDSL.NS", "CDSL"], ["NIFTYBEES.NS", "Nippon India ETF Nifty BeES"],
  ["BANKBEES.NS", "Nippon India ETF Bank BeES"], ["GOLDBEES.NS", "Nippon India ETF Gold BeES"],
  ["IVZINNIFTY.NS", "Invesco India Nifty ETF"], ["IVZINGOLD.NS", "Invesco India Gold ETF"],
  ["^NSEI", "NIFTY 50 Index"], ["^BSESN", "SENSEX Index"], ["^NSEBANK", "NIFTY Bank Index"],
];
const INTL_MAJORS: [string, string][] = [
  ["AAPL", "Apple"], ["GOOGL", "Alphabet (Google)"], ["NVDA", "NVIDIA"],
  ["MSFT", "Microsoft"], ["AMZN", "Amazon"], ["META", "Meta Platforms"],
  ["TSLA", "Tesla"], ["BRK-B", "Berkshire Hathaway"], ["JPM", "JPMorgan Chase"],
  ["V", "Visa"], ["MA", "Mastercard"], ["UNH", "UnitedHealth"], ["XOM", "Exxon Mobil"],
  ["WMT", "Walmart"], ["PG", "Procter & Gamble"], ["JNJ", "Johnson & Johnson"],
  ["HD", "Home Depot"], ["COST", "Costco"], ["NFLX", "Netflix"], ["AMD", "AMD"],
  ["INTC", "Intel"], ["CRM", "Salesforce"], ["ORCL", "Oracle"], ["ADBE", "Adobe"],
  ["PEP", "PepsiCo"], ["KO", "Coca-Cola"], ["MCD", "McDonald's"], ["DIS", "Disney"],
  ["NKE", "Nike"], ["BA", "Boeing"], ["GS", "Goldman Sachs"], ["MS", "Morgan Stanley"],
  ["IVZ", "Invesco Ltd"], ["QQQ", "Invesco QQQ Trust"], ["SPY", "SPDR S&P 500 ETF"],
  ["^GSPC", "S&P 500 Index"], ["^IXIC", "NASDAQ Composite"], ["^DJI", "Dow Jones Industrial Average"],
];
const INTL_TECH: [string, string][] = [
  ["PLTR", "Palantir"], ["COIN", "Coinbase"], ["SHOP", "Shopify"], ["UBER", "Uber"],
  ["ABNB", "Airbnb"], ["XYZ", "Block"], ["PYPL", "PayPal"],
  ["AVGO", "Broadcom"], ["TSM", "TSMC"], ["ASML", "ASML"], ["ARM", "Arm Holdings"],
  ["SMCI", "Super Micro Computer"], ["MU", "Micron"], ["QCOM", "Qualcomm"],
  ["TXN", "Texas Instruments"], ["AMAT", "Applied Materials"], ["LRCX", "Lam Research"],
  ["NOW", "ServiceNow"], ["SNOW", "Snowflake"], ["DDOG", "Datadog"], ["NET", "Cloudflare"],
  ["CRWD", "CrowdStrike"], ["PANW", "Palo Alto Networks"], ["ZS", "Zscaler"],
  ["MDB", "MongoDB"], ["TEAM", "Atlassian"], ["WDAY", "Workday"], ["ADSK", "Autodesk"],
  ["INTU", "Intuit"], ["BKNG", "Booking Holdings"],
];

const IN_EXTENDED: [string, string][] = [
  ["TECHM.NS", "Tech Mahindra"], ["HINDALCO.NS", "Hindalco Industries"],
  ["BPCL.NS", "Bharat Petroleum"], ["IOC.NS", "Indian Oil Corporation"],
  ["BAJAJ-AUTO.NS", "Bajaj Auto"], ["EICHERMOT.NS", "Eicher Motors"],
  ["HEROMOTOCO.NS", "Hero MotoCorp"], ["TATACONSUM.NS", "Tata Consumer Products"],
  ["APOLLOHOSP.NS", "Apollo Hospitals"], ["BRITANNIA.NS", "Britannia Industries"],
  ["DABUR.NS", "Dabur India"], ["HAVELLS.NS", "Havells India"],
  ["SIEMENS.NS", "Siemens India"], ["DLF.NS", "DLF Ltd"], ["IRCTC.NS", "IRCTC"],
  ["ZYDUSLIFE.NS", "Zydus Lifesciences"], ["LUPIN.NS", "Lupin"],
  ["BANKBARODA.NS", "Bank of Baroda"], ["PNB.NS", "Punjab National Bank"],
  ["CANBK.NS", "Canara Bank"], ["IDFCFIRSTB.NS", "IDFC First Bank"],
  ["INDUSINDBK.NS", "IndusInd Bank"], ["TATAPOWER.NS", "Tata Power"],
  ["ADANIGREEN.NS", "Adani Green Energy"], ["VEDL.NS", "Vedanta"],
  ["HINDZINC.NS", "Hindustan Zinc"], ["AMBUJACEM.NS", "Ambuja Cements"],
  ["BERGEPAINT.NS", "Berger Paints"], ["UPL.NS", "UPL Ltd"],
];
const INTL_EXTENDED: [string, string][] = [
  ["LLY", "Eli Lilly"], ["ABT", "Abbott Laboratories"], ["ACN", "Accenture"],
  ["IBM", "IBM"], ["CAT", "Caterpillar"], ["GE", "GE Aerospace"],
  ["HON", "Honeywell"], ["SBUX", "Starbucks"], ["AMGN", "Amgen"],
];
export const CATALOG: CatalogEntry[] = [
  ...IN_MAJORS.map(([symbol, name]) => ({ symbol, name, market: "IN" as Market, pack: "India majors" })),
  ...IN_FINANCE_ETF.map(([symbol, name]) => ({ symbol, name, market: "IN" as Market, pack: "India finance & ETFs" })),
  ...INTL_MAJORS.map(([symbol, name]) => ({ symbol, name, market: "INTL" as Market, pack: "International majors" })),
  ...INTL_TECH.map(([symbol, name]) => ({ symbol, name, market: "INTL" as Market, pack: "International tech & growth" })),
  ...IN_EXTENDED.map(([symbol, name]) => ({ symbol, name, market: "IN" as Market, pack: "India extended" })),
  ...INTL_EXTENDED.map(([symbol, name]) => ({ symbol, name, market: "INTL" as Market, pack: "International extended" })),
];
export const catalogName = (symbol: string) =>
  CATALOG.find((c) => c.symbol === symbol)?.name ?? symbol;

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const cache = new Map<string, { at: number; quote: Quote }>();
const CACHE_MS = 60_000;

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`provider HTTP ${res.status}`);
  return res.json();
}

interface YahooChart {
  chart?: { result?: {
    meta?: Record<string, unknown>;
    timestamp?: number[];
    indicators?: { quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[] };
  }[] };
}

export async function yahooQuote(symbol: string, range = "6mo"): Promise<Quote> {
  const cacheKey = `${symbol}:${range}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.quote;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`;
  const data = (await fetchJson(url)) as YahooChart;
  const result = data.chart?.result?.[0];
  if (!result?.meta) throw new Error(`no data for ${symbol}`);
  const meta = result.meta;
  const ts = result.timestamp ?? [];
  const q = result.indicators?.quote?.[0] ?? {};
  const bars: Quote["bars"] = [];
  for (let i = 0; i < ts.length; i++) {
    const c = q.close?.[i];
    if (c == null) continue;
    bars.push({ t: ts[i] * 1000, o: q.open?.[i] ?? c, h: q.high?.[i] ?? c, l: q.low?.[i] ?? c, c, v: q.volume?.[i] ?? 0 });
  }
  const closes = bars.map((b) => b.c);
  const price = Number(meta.regularMarketPrice ?? closes[closes.length - 1]);
  if (!Number.isFinite(price)) throw new Error(`no price for ${symbol}`);
  const prev = Number(closes[closes.length - 2] ?? meta.chartPreviousClose ?? price);
  const asOfTs = Number(meta.regularMarketTime ?? ts[ts.length - 1] ?? Date.now() / 1000);
  const ageMin = (Date.now() / 1000 - asOfTs) / 60;
  const quote: Quote = {
    symbol,
    name: String(meta.longName ?? meta.shortName ?? catalogName(symbol)),
    market: marketOf(symbol),
    currency: String(meta.currency ?? currencyOf(symbol)),
    price,
    changePercent: prev ? ((price - prev) / prev) * 100 : null,
    source: "Yahoo Finance (public feed)",
    asOf: new Date(asOfTs * 1000).toISOString(),
    marketState: ageMin < 20 ? "live" : ageMin < 60 * 24 ? "delayed" : "closed",
    week52High: meta.fiftyTwoWeekHigh != null ? Number(meta.fiftyTwoWeekHigh) : null,
    week52Low: meta.fiftyTwoWeekLow != null ? Number(meta.fiftyTwoWeekLow) : null,
    closes,
    bars,
    score: closes.length >= 10 ? momentumScore(closes, meta.fiftyTwoWeekHigh as number, meta.fiftyTwoWeekLow as number) : null,
  };
  cache.set(cacheKey, { at: Date.now(), quote });
  return quote;
}

const RANGE_DAYS: Record<string, number> = { "1mo": 31, "3mo": 92, "6mo": 183, "1y": 366 };
const rangeDays = (range: string) => RANGE_DAYS[range] ?? 183;

function marketStateOf(asOfTsSec: number): Quote["marketState"] {
  const ageMin = (Date.now() / 1000 - asOfTsSec) / 60;
  return ageMin < 20 ? "live" : ageMin < 60 * 24 ? "delayed" : "closed";
}

/** Assemble a Quote from a key provider's price + whatever history it gave. */
function providerQuote(
  symbol: string, source: string, price: number,
  changePercent: number | null, asOfTsSec: number, bars: Quote["bars"],
): Quote {
  const closes = bars.map((b) => b.c);
  return {
    symbol,
    name: catalogName(symbol),
    market: marketOf(symbol),
    currency: currencyOf(symbol),
    price,
    changePercent,
    source,
    asOf: new Date(asOfTsSec * 1000).toISOString(),
    marketState: marketStateOf(asOfTsSec),
    week52High: null,
    week52Low: null,
    closes,
    bars,
    score: closes.length >= 10 ? momentumScore(closes) : null,
    historyUnavailable: bars.length < 2,
  };
}

/* Fallback quotes are cached per provider so a Yahoo outage does not turn
 * into a provider-quota outage. Alpha Vantage free tier is ~25 calls/day,
 * so its fallback cache is deliberately longer. */
const fallbackCache = new Map<string, { at: number; quote: Quote }>();
const FALLBACK_CACHE_MS: Record<string, number> = { Finnhub: CACHE_MS, "Alpha Vantage": 15 * 60_000 };

async function cachedFallback(
  provider: string, symbol: string, range: string, fn: () => Promise<Quote>,
): Promise<Quote> {
  const key = `${provider}:${symbol}:${range}`;
  const hit = fallbackCache.get(key);
  if (hit && Date.now() - hit.at < (FALLBACK_CACHE_MS[provider] ?? CACHE_MS)) return hit.quote;
  const quote = await fn();
  fallbackCache.set(key, { at: Date.now(), quote });
  return quote;
}

export async function finnhubPrice(symbol: string, apiKey: string): Promise<number> {
  const data = (await fetchJson(
    `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}`,
    { "X-Finnhub-Token": apiKey },
  )) as { c?: number };
  if (!data.c) throw new Error("Finnhub returned no price");
  return data.c;
}

/**
 * Full quote from Finnhub alone (Yahoo-down fallback). /quote gives the
 * current price; /stock/candle history is premium on free plans, so a
 * candle failure degrades to a price-only quote labelled
 * historyUnavailable instead of failing the whole quote.
 */
export async function finnhubQuote(symbol: string, apiKey: string, range = "6mo"): Promise<Quote> {
  return cachedFallback("Finnhub", symbol, range, async () => {
    const headers = { "X-Finnhub-Token": apiKey };
    const data = (await fetchJson(
      `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}`, headers,
    )) as { c?: number; pc?: number; dp?: number; t?: number };
    if (!data.c) throw new Error("Finnhub returned no price");
    const price = data.c;
    const changePercent = data.dp ?? (data.pc ? ((price - data.pc) / data.pc) * 100 : null);
    let bars: Quote["bars"] = [];
    try {
      const to = Math.floor(Date.now() / 1000);
      const from = to - rangeDays(range) * 86_400;
      const candle = (await fetchJson(
        `https://finnhub.io/api/v1/stock/candle?symbol=${encodeURIComponent(symbol)}&resolution=D&from=${from}&to=${to}`,
        headers,
      )) as { s?: string; t?: number[]; o?: number[]; h?: number[]; l?: number[]; c?: number[]; v?: number[] };
      if (candle.s === "ok" && candle.t && candle.c) {
        bars = candle.t
          .map((t, i) => ({
            t: t * 1000,
            o: candle.o?.[i] ?? candle.c![i], h: candle.h?.[i] ?? candle.c![i],
            l: candle.l?.[i] ?? candle.c![i], c: candle.c![i], v: candle.v?.[i] ?? 0,
          }))
          .filter((b) => Number.isFinite(b.c));
      }
    } catch {
      bars = []; // premium/failed history: price-only quote, labelled as such
    }
    return providerQuote(symbol, "Finnhub", price, changePercent, data.t || Date.now() / 1000, bars);
  });
}

/** Alpha Vantage symbol mapping: Indian listings use the .BSE suffix there
 *  (no .NS), class shares use a dot (BRK.B). Indices are unsupported. */
function alphaVantageSymbol(symbol: string): string {
  if (symbol.startsWith("^")) throw new Error(`Alpha Vantage does not support index ${symbol}`);
  const inMatch = symbol.match(/^(.+)\.(NS|BO)$/i);
  if (inMatch) return `${inMatch[1]}.BSE`;
  return symbol.replace("-", ".");
}

export async function alphaVantagePrice(symbol: string, apiKey: string): Promise<number> {
  // Alpha Vantage only supports apikey query auth (documented method).
  const data = (await fetchJson(
    `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(alphaVantageSymbol(symbol))}&apikey=${encodeURIComponent(apiKey)}`,
  )) as { "Global Quote"?: { "05. price"?: string } };
  const price = Number(data["Global Quote"]?.["05. price"]);
  if (!price) throw new Error("Alpha Vantage returned no price (quota?)");
  return price;
}

/**
 * Full quote from Alpha Vantage alone (Yahoo-down fallback):
 * TIME_SERIES_DAILY compact (~100 sessions) gives real history + latest
 * close in one call, which matters at ~25 free calls/day. Indian symbols
 * resolve to their BSE listing and are labelled as such.
 */
export async function alphaVantageQuote(symbol: string, apiKey: string, range = "6mo"): Promise<Quote> {
  return cachedFallback("Alpha Vantage", symbol, range, async () => {
    const avSymbol = alphaVantageSymbol(symbol);
    const data = (await fetchJson(
      `https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&symbol=${encodeURIComponent(avSymbol)}&outputsize=compact&apikey=${encodeURIComponent(apiKey)}`,
    )) as {
      "Time Series (Daily)"?: Record<string, Record<string, string>>;
      Note?: string; Information?: string; "Error Message"?: string;
    };
    const series = data["Time Series (Daily)"];
    if (!series) {
      throw new Error(
        data.Note || data.Information
          ? "Alpha Vantage quota reached (free tier ~25 calls/day)"
          : "Alpha Vantage returned no data",
      );
    }
    const cutoff = Date.now() - rangeDays(range) * 86_400_000;
    const bars: Quote["bars"] = Object.entries(series)
      .map(([date, row]) => ({
        t: Date.parse(`${date}T00:00:00Z`),
        o: Number(row["1. open"]), h: Number(row["2. high"]),
        l: Number(row["3. low"]), c: Number(row["4. close"]),
        v: Number(row["5. volume"] ?? 0),
      }))
      .filter((b) => Number.isFinite(b.c) && b.c > 0 && b.t >= cutoff)
      .sort((a, b) => a.t - b.t);
    if (!bars.length) throw new Error("Alpha Vantage returned no bars");
    const price = bars[bars.length - 1].c;
    const prev = bars[bars.length - 2]?.c;
    const source = avSymbol.endsWith(".BSE") ? "Alpha Vantage (BSE listing)" : "Alpha Vantage";
    return providerQuote(
      symbol, source, price,
      prev ? ((price - prev) / prev) * 100 : null,
      bars[bars.length - 1].t / 1000, bars,
    );
  });
}

export interface ProviderKeys { finnhub?: string | null; alphaVantage?: string | null; mode?: string; }

/**
 * Quote with provider chain. Yahoo is the base (history + score); a
 * configured key provider refreshes the current price on top. If Yahoo
 * fails entirely and a key is configured, the key provider serves the
 * whole quote instead (Finnhub for international symbols, then Alpha
 * Vantage for any symbol) so cloud-IP blocking does not blank prices.
 * With no key (or mode "yahoo") a Yahoo failure still throws honestly.
 */
export async function getQuote(symbol: string, keys: ProviderKeys = {}, range = "6mo"): Promise<Quote> {
  let base: Quote;
  try {
    base = await yahooQuote(symbol, range);
  } catch (yahooError) {
    if (keys.mode === "yahoo" || (!keys.finnhub && !keys.alphaVantage)) throw yahooError;
    const failures: string[] = [];
    if (keys.finnhub && marketOf(symbol) === "INTL") {
      try { return await finnhubQuote(symbol, keys.finnhub, range); }
      catch (e) { failures.push(`Finnhub: ${(e as Error).message}`); }
    }
    if (keys.alphaVantage) {
      try { return await alphaVantageQuote(symbol, keys.alphaVantage, range); }
      catch (e) { failures.push(`Alpha Vantage: ${(e as Error).message}`); }
    }
    throw new Error(
      `no quote for ${symbol}: Yahoo failed (${(yahooError as Error).message})` +
      (failures.length ? `; fallback failed (${failures.join("; ")})` : "; no fallback provider for this symbol"),
    );
  }
  const tryProvider = async (name: string, fn: () => Promise<number>) => {
    try {
      const price = await fn();
      return { ...base, price, source: name, asOf: new Date().toISOString(), marketState: "live" as const };
    } catch {
      return null;
    }
  };
  if (keys.mode !== "yahoo") {
    if (keys.finnhub && marketOf(symbol) === "INTL") {
      const q = await tryProvider("Finnhub", () => finnhubPrice(symbol, keys.finnhub!));
      if (q) return q;
    }
    if (keys.alphaVantage) {
      const label = /\.(NS|BO)$/i.test(symbol) ? "Alpha Vantage (BSE listing)" : "Alpha Vantage";
      const q = await tryProvider(label, () => alphaVantagePrice(symbol, keys.alphaVantage!));
      if (q) return q;
    }
  }
  return base;
}


export async function searchStocks(query: string) {
  const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=12&newsCount=0`;
  const data = (await fetchJson(url)) as {
    quotes?: { symbol: string; shortname?: string; longname?: string; exchange?: string; quoteType?: string }[];
  };
  const results = (data.quotes ?? [])
    .filter((x) => x.symbol && ["EQUITY", "ETF", "INDEX"].includes(x.quoteType ?? "EQUITY"))
    .slice(0, 10);
  const priced = await Promise.allSettled(results.map(async (r) => {
    const q = await yahooQuote(r.symbol, "1mo");
    return {
      symbol: r.symbol, name: r.longname ?? r.shortname ?? q.name,
      exchange: r.exchange ?? "", market: marketOf(r.symbol),
      price: q.price, changePercent: q.changePercent, currency: q.currency,
      source: q.source, asOf: q.asOf, marketState: q.marketState,
    };
  }));
  return priced.filter((p) => p.status === "fulfilled").map((p) => (p as PromiseFulfilledResult<unknown>).value);
}
