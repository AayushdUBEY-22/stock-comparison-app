import { useCallback, useEffect, useState } from "react";

/* Standalone web UI — preserves the original app's workflows:
   Overview / Markets / Compare / Portfolio / Coach / Alerts,
   Indian vs International segregation everywhere, paper trading (simulated),
   trend verdict, screener, SIP simulator, owner-only data-source settings. */

type Json = Record<string, unknown>;
function csrfToken(): string {
  const m = document.cookie.match(/(?:^|; )sca_csrf=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : "";
}
async function api<T = Json>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const res = await fetch(path, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(method !== "GET" ? { "x-csrf-token": csrfToken() } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
  return data;
}
const fmt = (n: number | null | undefined, cur = "") =>
  n == null ? "—" : `${cur === "INR" ? "₹" : cur === "USD" ? "$" : ""}${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const pct = (n: number | null | undefined) =>
  n == null ? "—" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

interface Quote {
  symbol: string; name: string; market: string; currency: string; price: number;
  changePercent: number | null; source: string; asOf: string; marketState: string;
  historyUnavailable?: boolean;
  score: { score: number; label: string; reasons: string[]; cautions: string[] } | null;
}

function QuoteRow({ q, action }: { q: Quote; action?: React.ReactNode }) {
  return (
    <div className="row">
      <div>
        <strong>{q.symbol}</strong> <span className="muted">{q.name}</span>{" "}
        <span className="badge">{q.market === "IN" ? "🇮🇳 Indian" : "🌍 International"}</span>
        <div className="muted">{q.source} · {new Date(q.asOf).toLocaleString()} · {q.marketState}{q.historyUnavailable ? " · price only, history unavailable" : ""}</div>
      </div>
      <div style={{ textAlign: "right" }}>
        <div>{fmt(q.price, q.currency)}{" "}
          <span className={(q.changePercent ?? 0) >= 0 ? "up" : "down"}>{pct(q.changePercent)}</span>
        </div>
        {q.score && <div className="muted">Trend <span className="score">{q.score.score}</span>/100 · {q.score.label}</div>}
        {action}
      </div>
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState<{ email: string; name: string; role: string } | null>(null);
  const [tab, setTab] = useState("Overview");
  const [market, setMarket] = useState<"IN" | "INTL">("IN");
  const [error, setError] = useState("");
  const [catalog, setCatalog] = useState<Json | null>(null);
  const [comparison, setComparison] = useState<Json | null>(null);
  const [portfolio, setPortfolio] = useState<Json | null>(null);
  const [watchlists, setWatchlists] = useState<Json | null>(null);
  const [alerts, setAlerts] = useState<Json | null>(null);
  const [coach, setCoach] = useState<Json | null>(null);
  const [search, setSearch] = useState("");
  const [searchResults, setSearchResults] = useState<Json | null>(null);
  const [detail, setDetail] = useState<Json | null>(null);
  const [email, setEmail] = useState("owner@example.com");
  const [password, setPassword] = useState("");
  const [filter, setFilter] = useState("all");

  const load = useCallback(async () => {
    try {
      const [cat, comp, port, wl, al, co] = await Promise.all([
        api("/api/v1/catalog"), api("/api/v1/comparison"), api("/api/v1/portfolio"),
        api("/api/v1/watchlists"), api("/api/v1/alerts"), api("/api/v1/coach"),
      ]);
      setCatalog(cat); setComparison(comp); setPortfolio(port);
      setWatchlists(wl); setAlerts(al); setCoach(co);
    } catch (e) { setError(String((e as Error).message)); }
  }, []);

  useEffect(() => {
    api<{ user: { email: string; name: string; role: string } }>("/api/v1/auth/me")
      .then((d) => { setUser(d.user); void load(); })
      .catch(() => setUser(null));
  }, [load]);

  async function auth(mode: "login" | "register") {
    try {
      const d = await api<{ user: { email: string; name: string; role: string } }>(
        `/api/v1/auth/${mode}`,
        { method: "POST", body: JSON.stringify({ email, password, name: email.split("@")[0] }) },
      );
      setUser(d.user); setError(""); void load();
    } catch (e) { setError(String((e as Error).message)); }
  }

  if (!user) {
    return (
      <main>
        <h1>📈 Stock Comparison App</h1>
        <p className="muted">Indian + international stocks, trend verdict, paper trading (simulated). Not financial advice.</p>
        <div className="card">
          <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" />
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" />
          <div className="flex">
            <button className="primary" onClick={() => auth("login")}>Login</button>
            <button onClick={() => auth("register")}>Register</button>
          </div>
          {error && <p className="down">{error}</p>}
          <p className="muted">Local dev owner is seeded from OWNER_EMAIL / OWNER_PASSWORD in .env.</p>
        </div>
      </main>
    );
  }

  const items = ((catalog?.items ?? []) as (Quote & { pack: string })[])
    .filter((i) => i.market === market)
    .filter((i) => filter === "all" ? true
      : filter === "gainers" ? (i.changePercent ?? 0) > 0
      : filter === "losers" ? (i.changePercent ?? 0) < 0
      : filter === "strong" ? (i.score?.score ?? 0) >= 58
      : true);
  const verdict = comparison?.verdict as Json | null;
  const compList = [...((comparison?.indian ?? []) as Quote[]), ...((comparison?.international ?? []) as Quote[])];

  async function addToComparison(symbol: string) {
    try { setComparison(await api("/api/v1/comparison", { method: "POST", body: JSON.stringify({ symbol }) })); }
    catch (e) { setError(String((e as Error).message)); }
  }
  async function paperOrder(symbol: string, side: "buy" | "sell") {
    const qty = Number(prompt(`${side.toUpperCase()} ${symbol} — quantity (paper, simulated)?`, "10"));
    if (!qty) return;
    try {
      await api("/api/v1/portfolio/orders", {
        method: "POST",
        body: JSON.stringify({ symbol, side, quantity: qty, idempotencyKey: crypto.randomUUID() }),
      });
      setPortfolio(await api("/api/v1/portfolio"));
    } catch (e) { setError(String((e as Error).message)); }
  }
  async function showDetail(symbol: string) {
    try { setDetail(await api(`/api/v1/stocks/${encodeURIComponent(symbol)}/detail?range=6mo`)); }
    catch (e) { setError(String((e as Error).message)); }
  }

  return (
    <>
      <header>
        <h1>📈 Stock Comparison</h1>
        <div className="flex">
          <span className="muted">{user.email} · {user.role}</span>
          <button onClick={() => void load()}>↻ Refresh</button>
          <button onClick={async () => { await api("/api/v1/auth/logout", { method: "POST" }); setUser(null); }}>Logout</button>
        </div>
      </header>
      <main>
        {error && <div className="card down">{error}</div>}
        <div className="flex" role="tablist" aria-label="Market">
          <button className={market === "IN" ? "active" : ""} onClick={() => setMarket("IN")}>🇮🇳 Indian</button>
          <button className={market === "INTL" ? "active" : ""} onClick={() => setMarket("INTL")}>🌍 International</button>
        </div>

        {tab === "Overview" && (
          <>
            <div className="card">
              <h2>Strongest trend right now</h2>
              {verdict ? (
                <>
                  <div className="score">{String(verdict.symbol)} · {String(verdict.score)}/100 · {String(verdict.label)}</div>
                  <ul>{((verdict.reasons ?? []) as string[]).map((r) => <li key={r}>{r}</li>)}</ul>
                  <p className="muted">{((verdict.cautions ?? []) as string[]).join(" · ")}</p>
                </>
              ) : <p className="muted">Add stocks in Compare to get a verdict.</p>}
              <p className="muted">Trend score only — not financial advice. Prices may be delayed; source and time shown per stock.</p>
            </div>
            <div className="card">
              <h2>{market === "IN" ? "🇮🇳 Indian" : "🌍 International"} movers</h2>
              {(((catalog?.movers as Json)?.[market] as Json)?.gainers as { quote: Quote }[] ?? [])
                .map((m) => <QuoteRow key={m.quote.symbol} q={m.quote} />)}
            </div>
            <div className="card">
              <h2>Paper portfolio (simulated)</h2>
              {((portfolio?.wallets ?? []) as { currency: string; cash: number }[])
                .map((w) => <div key={w.currency} className="row"><span>{w.currency} virtual cash</span><strong>{fmt(w.cash, w.currency)}</strong></div>)}
            </div>
          </>
        )}

        {tab === "Markets" && (
          <>
            <div className="card">
              <h2>Search any stock</h2>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Motilal, Invesco, Google, ideaForge…" />
              <button className="primary" onClick={async () => {
                try { setSearchResults(await api(`/api/v1/search?q=${encodeURIComponent(search)}`)); }
                catch (e) { setError(String((e as Error).message)); }
              }}>Search</button>
              {searchResults && (
                <>
                  <h3>🇮🇳 Indian results</h3>
                  {((searchResults.indian ?? []) as Quote[]).map((q) => (
                    <QuoteRow key={q.symbol} q={q} action={<button onClick={() => addToComparison(q.symbol)}>Add to compare</button>} />
                  ))}
                  <h3>🌍 International results</h3>
                  {((searchResults.international ?? []) as Quote[]).map((q) => (
                    <QuoteRow key={q.symbol} q={q} action={<button onClick={() => addToComparison(q.symbol)}>Add to compare</button>} />
                  ))}
                </>
              )}
            </div>
            <div className="card">
              <h2>{market === "IN" ? "🇮🇳 Indian catalog" : "🌍 International catalog"}</h2>
              <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Screener filter">
                <option value="all">Screener: all</option>
                <option value="gainers">Gainers</option>
                <option value="losers">Losers</option>
                <option value="strong">Strong trend (score ≥ 58)</option>
              </select>
              {items.map((i) => (
                <QuoteRow key={i.symbol} q={i} action={
                  <span className="flex">
                    <button onClick={() => showDetail(i.symbol)}>Chart</button>
                    <button onClick={() => addToComparison(i.symbol)}>Compare</button>
                    <button onClick={() => paperOrder(i.symbol, "buy")}>Paper buy</button>
                  </span>
                } />
              ))}
            </div>
            {detail && (
              <div className="card">
                <h2>{String(detail.symbol)} detail</h2>
                <p>{fmt(detail.price as number, detail.currency as string)} · {String(detail.source)} · {String(detail.asOf)}</p>
                <Sparkline bars={(detail.bars ?? []) as { c: number }[]} />
                <pre className="muted">{JSON.stringify(detail.indicators, null, 1)}</pre>
              </div>
            )}
            <Watchlists data={watchlists} reload={load} />
          </>
        )}

        {tab === "Compare" && (
          <>
            <div className="card">
              <h2>🇮🇳 Indian comparison</h2>
              {((comparison?.indian ?? []) as Quote[]).map((q) => (
                <QuoteRow key={q.symbol} q={q} action={<button onClick={async () =>
                  setComparison(await api(`/api/v1/comparison/${encodeURIComponent(q.symbol)}`, { method: "DELETE" }))}>Remove</button>} />
              ))}
            </div>
            <div className="card">
              <h2>🌍 International comparison</h2>
              {((comparison?.international ?? []) as Quote[]).map((q) => (
                <QuoteRow key={q.symbol} q={q} action={<button onClick={async () =>
                  setComparison(await api(`/api/v1/comparison/${encodeURIComponent(q.symbol)}`, { method: "DELETE" }))}>Remove</button>} />
              ))}
              <p className="muted">{compList.length}/10 stocks · combined verdict on Overview.</p>
            </div>
            {(user.role === "owner" || user.role === "admin") && <DataSourceSettings />}
          </>
        )}

        {tab === "Portfolio" && (
          <div className="card">
            <h2>Paper portfolio — simulated, virtual funds only</h2>
            {((portfolio?.wallets ?? []) as { currency: string; cash: number }[])
              .map((w) => <div key={w.currency} className="row"><span>{w.currency} cash</span><strong>{fmt(w.cash, w.currency)}</strong></div>)}
            <h3>Holdings</h3>
            {((portfolio?.holdings ?? []) as Json[]).map((h) => (
              <div key={String(h.symbol)} className="row">
                <span><strong>{String(h.symbol)}</strong> × {String(h.quantity)} @ {fmt(h.avgPrice as number)}</span>
                <span>
                  {h.livePrice != null ? fmt(h.livePrice as number) : "price unavailable"}{" "}
                  <span className={((h.pnl as number) ?? 0) >= 0 ? "up" : "down"}>{pct(h.pnlPercent as number)}</span>{" "}
                  <button onClick={() => paperOrder(String(h.symbol), "sell")}>Paper sell</button>
                </span>
              </div>
            ))}
            <h3>Order history</h3>
            {((portfolio?.orders ?? []) as Json[]).map((o) => (
              <div key={String(o.id)} className="row">
                <span>{String(o.side).toUpperCase()} {String(o.symbol)} × {String(o.quantity)}</span>
                <span>{fmt(o.price as number, o.currency as string)} · {new Date(String(o.createdAt)).toLocaleString()}</span>
              </div>
            ))}
            <button onClick={async () => setPortfolio(await api("/api/v1/portfolio/reset", { method: "POST" }))}>Reset paper portfolio</button>
          </div>
        )}

        {tab === "Coach" && (
          <>
            <div className="card">
              <h2>🎯 Trend Coach (paper portfolio)</h2>
              <ul>{((coach?.nudges ?? []) as string[]).map((n) => <li key={n}>{n}</li>)}</ul>
              <p className="muted">
                NIFTY 1M {pct((coach?.benchmarks as Json)?.nifty1mPercent as number)} ·
                S&amp;P 500 1M {pct((coach?.benchmarks as Json)?.sp5001mPercent as number)} ·
                Portfolio {pct(coach?.portfolioReturnPercent as number)}
              </p>
              <p className="muted">{String(coach?.disclaimer ?? "")}</p>
            </div>
            <SipSimulator />
          </>
        )}

        {tab === "Alerts" && <Alerts data={alerts} reload={load} />}
      </main>
      <nav className="tabs">
        {["Overview", "Markets", "Compare", "Portfolio", "Coach", "Alerts"].map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>{t}</button>
        ))}
      </nav>
    </>
  );
}

function Sparkline({ bars }: { bars: { c: number }[] }) {
  if (bars.length < 2) return <p className="muted">Not enough history</p>;
  const closes = bars.map((b) => b.c);
  const min = Math.min(...closes), max = Math.max(...closes);
  const points = closes.map((c, i) =>
    `${(i / (closes.length - 1)) * 300},${60 - ((c - min) / Math.max(1e-9, max - min)) * 55}`).join(" ");
  return (
    <svg viewBox="0 0 300 64" width="100%" height="64" role="img" aria-label="Price chart">
      <polyline points={points} fill="none" stroke="#38bdf8" strokeWidth="2" />
    </svg>
  );
}

function Watchlists({ data, reload }: { data: Json | null; reload: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const lists = (data?.watchlists ?? []) as Json[];
  return (
    <div className="card">
      <h2>Watchlists</h2>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New watchlist name" />
      <button onClick={async () => { await api("/api/v1/watchlists", { method: "POST", body: JSON.stringify({ name }) }); setName(""); void reload(); }}>Create</button>
      {lists.map((w) => (
        <div key={String(w.id)}>
          <h3>{String(w.name)}</h3>
          <p className="muted">🇮🇳 {((w.indian ?? []) as string[]).join(", ") || "—"} · 🌍 {((w.international ?? []) as string[]).join(", ") || "—"}</p>
          <input value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="RELIANCE.NS or AAPL" />
          <button onClick={async () => {
            await api(`/api/v1/watchlists/${String(w.id)}/items`, { method: "POST", body: JSON.stringify({ symbol }) });
            setSymbol(""); void reload();
          }}>Add</button>
          <button onClick={async () => {
            const next = window.prompt("Rename watchlist", String(w.name));
            if (next) { await api(`/api/v1/watchlists/${String(w.id)}`, { method: "PUT", body: JSON.stringify({ name: next }) }); void reload(); }
          }}>Rename</button>
          <button onClick={async () => { await api(`/api/v1/watchlists/${String(w.id)}`, { method: "DELETE" }); void reload(); }}>Delete list</button>
        </div>
      ))}
    </div>
  );
}

function Alerts({ data, reload }: { data: Json | null; reload: () => Promise<void> }) {
  const [symbol, setSymbol] = useState("RELIANCE.NS");
  const [condition, setCondition] = useState("above");
  const [target, setTarget] = useState("");
  const [qty, setQty] = useState("");
  const list = (data?.alerts ?? []) as Json[];
  return (
    <div className="card">
      <h2>GTT-style price alerts</h2>
      <p className="muted">Trigger writes an outbox event; the worker executes the optional paper order exactly once.</p>
      <input value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="Symbol" />
      <select value={condition} onChange={(e) => setCondition(e.target.value)}>
        <option value="above">rises above</option>
        <option value="below">falls below</option>
      </select>
      <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="Target price" inputMode="decimal" />
      <input value={qty} onChange={(e) => setQty(e.target.value)} placeholder="Paper buy qty (optional)" inputMode="numeric" />
      <button className="primary" onClick={async () => {
        await api("/api/v1/alerts", {
          method: "POST",
          body: JSON.stringify({
            symbol, condition, targetPrice: Number(target),
            paperOrderQty: qty ? Number(qty) : null,
            paperOrderSide: qty ? "buy" : null,
          }),
        });
        void reload();
      }}>Create alert</button>
      {list.map((a) => (
        <div key={String(a.id)} className="row">
          <span><strong>{String(a.symbol)}</strong> {String(a.condition)} {fmt(a.targetPrice as number)}</span>
          <span className="badge">{String(a.status)}</span>
          {a.status === "active" && (
            <button onClick={async () => { await api(`/api/v1/alerts/${String(a.id)}`, { method: "DELETE" }); void reload(); }}>Cancel</button>
          )}
        </div>
      ))}
    </div>
  );
}

function SipSimulator() {
  const [monthly, setMonthly] = useState("10000");
  const [years, setYears] = useState("10");
  const [ret, setRet] = useState("12");
  const [result, setResult] = useState<Json | null>(null);
  return (
    <div className="card">
      <h2>SIP what-if simulator</h2>
      <input value={monthly} onChange={(e) => setMonthly(e.target.value)} placeholder="Monthly ₹" />
      <input value={years} onChange={(e) => setYears(e.target.value)} placeholder="Years" />
      <input value={ret} onChange={(e) => setRet(e.target.value)} placeholder="Assumed return % p.a." />
      <button className="primary" onClick={async () => setResult(await api("/api/v1/simulate/sip", {
        method: "POST",
        body: JSON.stringify({ monthly: Number(monthly), years: Number(years), assumedAnnualReturnPercent: Number(ret) }),
      }))}>Simulate</button>
      {result && (
        <p>Invested {fmt(result.invested as number, "INR")} → estimated {fmt(result.estimatedValue as number, "INR")}
          <span className="muted"> ({String(result.assumption)})</span></p>
      )}
    </div>
  );
}

function DataSourceSettings() {
  const [settings, setSettings] = useState<Json | null>(null);
  const [finnhub, setFinnhub] = useState("");
  const [av, setAv] = useState("");
  const [msg, setMsg] = useState("");
  useEffect(() => { api("/api/v1/settings/data-source").then(setSettings).catch(() => setSettings(null)); }, []);
  if (!settings) return null;
  return (
    <div className="card">
      <h2>Data source (owner only)</h2>
      <p className="muted">
        No key needed — Yahoo public feed is primary. Optional Finnhub / Alpha Vantage keys are
        encrypted server-side and never shown again.
        Finnhub: {String((settings.finnhub as Json)?.masked ?? "not configured")} ·
        Alpha Vantage: {String((settings.alphaVantage as Json)?.masked ?? "not configured")}
      </p>
      <input type="password" autoComplete="off" value={finnhub} onChange={(e) => setFinnhub(e.target.value)} placeholder="Finnhub API key (optional)" />
      <input type="password" autoComplete="off" value={av} onChange={(e) => setAv(e.target.value)} placeholder="Alpha Vantage API key (optional)" />
      <button className="primary" onClick={async () => {
        try {
          await api("/api/v1/settings/data-source", {
            method: "PUT",
            body: JSON.stringify({
              mode: "auto",
              ...(finnhub ? { finnhubApiKey: finnhub } : {}),
              ...(av ? { alphaVantageApiKey: av } : {}),
            }),
          });
          setFinnhub(""); setAv(""); setMsg("Saved (encrypted).");
        } catch (e) { setMsg(String((e as Error).message)); }
      }}>Save keys</button>
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}
