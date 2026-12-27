/**
 * Market data providers. Yahoo Finance public endpoints are the no-key
 * primary; Finnhub / Alpha Vantage are optional when a key is configured.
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

export async function finnhubPrice(symbol: string, apiKey: string): Promise<number> {
  const data = (await fetchJson(
    `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}`,
    { "X-Finnhub-Token": apiKey },
  )) as { c?: number };
  if (!data.c) throw new Error("Finnhub returned no price");
  return data.c;
}

export async function alphaVantagePrice(symbol: string, apiKey: string): Promise<number> {
  // Alpha Vantage only supports apikey query auth (documented method).
  const data = (await fetchJson(
    `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(apiKey)}`,
  )) as { "Global Quote"?: { "05. price"?: string } };
  const price = Number(data["Global Quote"]?.["05. price"]);
  if (!price) throw new Error("Alpha Vantage returned no price (quota?)");
  return price;
}

export interface ProviderKeys { finnhub?: string | null; alphaVantage?: string | null; mode?: string; }

/** Quote with provider chain: configured key provider first, Yahoo fallback. */
export async function getQuote(symbol: string, keys: ProviderKeys = {}, range = "6mo"): Promise<Quote> {
  const base = await yahooQuote(symbol, range); // history + score always from Yahoo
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
      const q = await tryProvider("Alpha Vantage", () => alphaVantagePrice(symbol, keys.alphaVantage!));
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
